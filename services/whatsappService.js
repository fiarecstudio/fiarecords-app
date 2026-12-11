const mongoose = require('mongoose');
const pino = require('pino');
const qrcode = require('qrcode');
const WhatsappAuth = require('../models/WhatsappAuth');
const WhatsappMensaje = require('../models/WhatsappMensaje');
const WhatsappContacto = require('../models/WhatsappContacto');
const WhatsappMedia = require('../models/WhatsappMedia');

const MAX_MEDIA_BYTES = 10 * 1024 * 1024;
const FOTO_CACHE_MS = 24 * 60 * 60 * 1000;
const waMediaLogger = pino({ level: 'silent' });

let ioRef = null;
let socket = null;
let conexionActivaId = 0;
let conexionPromiseId = null;
let socketConexionId = null;
let baileysApi = null;
let authStateMongo = null;
let estado = { status: 'disconnected', connected: false, qr: null };
let estadoActual = 'disconnected';
let ultimoQrDataUrl = null;
let connectionPromise = null;
let inicializando = false;
let inicializacionPromise = null;
let reconnectTimer = null;
let suppressReconnect = false;
let fallosConsecutivos428 = 0;
let limpiezas428SinQr = 0;
let loteActivo = false;
const nombresContactosWhatsApp = new Map();
const mensajesEnCurso = new Map();
const procesosMensajeEnCurso = new Map();
const descargasMediaEnCurso = new Map();
const fotosEnCurso = new Map();
const migracionesLidEnCurso = new Map();
const historialesEnCurso = new Map();
const historialSolicitadoEn = new Map();
const timestampsConversacionWA = new Map();
const idsEnviadosDesdeApp = new Set();

function registrarIdEnviadoDesdeApp(messageId) {
    const id = String(messageId || '');
    if (!id) return;
    idsEnviadosDesdeApp.add(id);
    const expiration = setTimeout(() => idsEnviadosDesdeApp.delete(id), 120_000);
    expiration.unref?.();
}

function consumirIdEnviadoDesdeApp(messageId) {
    if (!idsEnviadosDesdeApp.has(messageId)) return false;
    idsEnviadosDesdeApp.delete(messageId);
    return true;
}

function emitirSocketWA(evento, payload) {
    if (!ioRef) return;
    ioRef.emit(evento, payload);
    ioRef.of('/chat').emit(evento, payload);
}

function emitirEstado() {
    emitirSocketWA('whatsapp:status', {
        status: estado.status,
        connected: estado.connected,
        qrAvailable: Boolean(ultimoQrDataUrl),
        estado: estadoActual,
        conectado: estado.connected
    });
}

function actualizarEstado(status, connected = false, extra = {}) {
    estadoActual = status === 'connected'
        ? 'conectado'
        : status === 'disconnected' ? 'desconectado' : status;
    if (Object.prototype.hasOwnProperty.call(extra, 'qr')) {
        ultimoQrDataUrl = extra.qr;
    }
    estado = { ...estado, status, connected, ...extra };
    emitirEstado();
}

function normalizarTelefono(value) {
    const raw = String(value || '').trim();
    if (/^lid_[A-Za-z0-9._:-]+$/.test(raw)) return raw;
    const digits = raw.replace(/\D/g, '');
    if (/^521\d{10}$/.test(digits)) return digits.slice(3);
    if (/^52\d{10}$/.test(digits)) return digits.slice(2);
    if (/^\d{10,15}$/.test(digits)) return digits;
    throw new Error('El teléfono debe tener entre 10 y 15 dígitos o ser un identificador LID válido.');
}

function decodificarNombreWA(nombre) {
    const texto = String(nombre || '').trim();
    if (!/^(?:[0-9A-Fa-f]{2}\s+)+[0-9A-Fa-f]{2}$/.test(texto)) return texto;
    return Buffer.from(texto.replace(/\s+/g, ''), 'hex').toString('utf8');
}

function jidParaTelefono(telefono) {
    if (telefono.startsWith('lid_')) return `${telefono.slice(4)}@lid`;
    const numeroJid = /^\d{10}$/.test(telefono) ? `521${telefono}` : telefono;
    return `${numeroJid}@s.whatsapp.net`;
}

function jidATelefono(jid) {
    if (typeof jid !== 'string' || !jid.endsWith('@s.whatsapp.net')) return null;
    try {
        return normalizarTelefono(jid.split('@')[0].split(':')[0]);
    } catch (error) {
        return null;
    }
}

function telefonoContacto(value) {
    const telefonoJid = jidATelefono(value);
    if (telefonoJid || typeof value !== 'string' || value.includes('@')) return telefonoJid;
    try {
        return normalizarTelefono(value);
    } catch (error) {
        return null;
    }
}

async function resolverContactoEvento(contact, socketWA) {
    const candidates = [contact.id, contact.jid, contact.phoneNumber, contact.pn, contact.lid];
    for (const candidate of candidates) {
        const telefono = telefonoContacto(candidate);
        if (!telefono) continue;
        const jid = typeof candidate === 'string' && candidate.endsWith('@s.whatsapp.net')
            ? candidate
            : jidParaTelefono(telefono);
        return { telefono, jid };
    }

    const lidJid = candidates.find(value => typeof value === 'string' && value.endsWith('@lid'));
    if (!lidJid) return null;
    try {
        const jid = await socketWA.signalRepository?.lidMapping?.getPNForLID?.(lidJid);
        const telefono = jidATelefono(jid);
        if (telefono) return { telefono, jid };
    } catch (error) {
        console.warn('[WhatsApp] No se pudo resolver el contacto LID:', error.message);
    }
    return { telefono: `lid_${lidJid.split('@')[0]}`, jid: lidJid };
}

async function guardarContactoWhatsApp({ telefono, jid, nombreWhatsapp, pushName }) {
    const set = {};
    if (jid) set.jid = jid;
    const nombreWhatsappDecodificado = decodificarNombreWA(nombreWhatsapp);
    const pushNameDecodificado = decodificarNombreWA(pushName);
    if (nombreWhatsappDecodificado) set.nombreWhatsapp = nombreWhatsappDecodificado;
    if (pushNameDecodificado) set.pushName = pushNameDecodificado;
    const setOnInsert = { telefono };
    if (!jid) setOnInsert.jid = jidParaTelefono(telefono);
    const contacto = await WhatsappContacto.findOneAndUpdate(
        { telefono },
        {
            $set: set,
            $setOnInsert: setOnInsert
        },
        { new: true, upsert: true, setDefaultsOnInsert: true }
    ).lean();
    const nombre = contacto.nombreWhatsapp || contacto.pushName;
    if (nombre) nombresContactosWhatsApp.set(telefono, nombre);
    return contacto;
}

function extraerIdLidWA(value) {
    const raw = String(value || '').trim();
    const id = raw.endsWith('@lid')
        ? raw.slice(0, -4)
        : raw.startsWith('lid_') ? raw.slice(4) : '';
    return /^[A-Za-z0-9._:-]+$/.test(id) ? id : '';
}

function extraerTelefonoPnWA(value) {
    const raw = String(value || '').trim();
    if (raw.endsWith('@s.whatsapp.net')) return jidATelefono(raw);
    try {
        return normalizarTelefono(raw);
    } catch (error) {
        return null;
    }
}

async function migrarLidWhatsApp(lidValue, pnValue, miConexionId, socketWA) {
    const lidId = extraerIdLidWA(lidValue);
    const telefonoReal = extraerTelefonoPnWA(pnValue);
    if (!lidId || !telefonoReal) return null;

    const telefonoLid = `lid_${lidId}`;
    if (telefonoLid === telefonoReal) return null;
    const clave = `${telefonoLid}:${telefonoReal}`;
    const migracionPendiente = migracionesLidEnCurso.get(clave);
    if (migracionPendiente) return migracionPendiente;

    const tarea = (async () => {
        if (miConexionId !== undefined
            && (miConexionId !== conexionActivaId || socket !== socketWA)) return null;
        const jidReal = String(pnValue || '').endsWith('@s.whatsapp.net')
            ? String(pnValue)
            : jidParaTelefono(telefonoReal);
        await WhatsappMensaje.updateMany(
            { telefono: telefonoLid },
            { $set: { telefono: telefonoReal, jid: jidReal } }
        );
        await limitarMensajesWhatsApp(telefonoReal);
        if (miConexionId !== undefined
            && (miConexionId !== conexionActivaId || socket !== socketWA)) return null;

        const [contactoLid, contactoReal] = await Promise.all([
            WhatsappContacto.findOne({ telefono: telefonoLid }).lean(),
            WhatsappContacto.findOne({ telefono: telefonoReal }).lean()
        ]);
        if (miConexionId !== undefined
            && (miConexionId !== conexionActivaId || socket !== socketWA)) return null;
        const nombreWhatsapp = contactoReal?.nombreWhatsapp || contactoLid?.nombreWhatsapp || '';
        const pushName = contactoReal?.pushName || contactoLid?.pushName || '';
        const fotoUrl = contactoReal?.fotoUrl || contactoLid?.fotoUrl || '';
        const fotoActualizadaEn = contactoReal?.fotoActualizadaEn || contactoLid?.fotoActualizadaEn || null;
        const fusionado = await WhatsappContacto.findOneAndUpdate(
            { telefono: telefonoReal },
            {
                $set: {
                    jid: jidReal,
                    nombreWhatsapp,
                    pushName,
                    fotoUrl,
                    fotoActualizadaEn
                },
                $setOnInsert: { telefono: telefonoReal }
            },
            { new: true, upsert: true, setDefaultsOnInsert: true }
        ).lean();
        await WhatsappContacto.deleteOne({ telefono: telefonoLid });

        nombresContactosWhatsApp.delete(telefonoLid);
        const nombre = fusionado.nombreWhatsapp || fusionado.pushName;
        if (nombre) nombresContactosWhatsApp.set(telefonoReal, nombre);
        emitirSocketWA('whatsapp:contacto', {
            telefono: telefonoReal,
            telefonoAnterior: telefonoLid,
            migradoDesdeLid: true,
            nombreWhatsapp: fusionado.nombreWhatsapp,
            pushName: fusionado.pushName,
            fotoUrl: fusionado.fotoUrl
        });
        return { telefono: telefonoReal, jid: jidReal };
    })();

    migracionesLidEnCurso.set(clave, tarea);
    try {
        return await tarea;
    } finally {
        if (migracionesLidEnCurso.get(clave) === tarea) migracionesLidEnCurso.delete(clave);
    }
}

async function obtenerFotoPerfilWhatsApp(telefono, jid, socketWA, forzarActualizacion = false) {
    const pendiente = fotosEnCurso.get(telefono);
    if (pendiente) return pendiente;
    const tarea = (async () => {
        const existente = await WhatsappContacto.findOne({ telefono }).lean();
        const actualizada = existente?.fotoActualizadaEn
            ? new Date(existente.fotoActualizadaEn).getTime()
            : 0;
        if (!forzarActualizacion && actualizada && Date.now() - actualizada < FOTO_CACHE_MS) return existente.fotoUrl || '';
        const jidContacto = jid || existente?.jid;
        if (!jidContacto || typeof socketWA?.profilePictureUrl !== 'function') {
            return '';
        }

        let fotoUrl = '';
        try {
            const resultado = await socketWA.profilePictureUrl(jidContacto, 'image');
            if (typeof resultado === 'string' && resultado) {
                const url = new URL(resultado);
                if (url.protocol === 'https:') fotoUrl = url.href;
            }
        } catch (error) {
            const codigo = String(error?.output?.payload?.error || error?.message || '').toLowerCase();
            if (!codigo.includes('item-not-found') && !codigo.includes('not-authorized')) {
                console.warn('[WhatsApp] No se pudo obtener la foto de perfil:', error.message);
            }
            fotoUrl = '';
        }
        if (fotoUrl) {
            await WhatsappContacto.updateOne(
                { telefono },
                { $set: { jid: jidContacto, fotoUrl, fotoActualizadaEn: new Date() } },
                { upsert: true }
            );
        } else {
            await WhatsappContacto.updateOne(
                { telefono },
                {
                    $set: { jid: jidContacto, fotoActualizadaEn: new Date() },
                    $unset: { fotoUrl: 1 }
                },
                { upsert: true }
            );
        }
        return fotoUrl;
    })();
    fotosEnCurso.set(telefono, tarea);
    try {
        return await tarea;
    } finally {
        if (fotosEnCurso.get(telefono) === tarea) fotosEnCurso.delete(telefono);
    }
}

async function obtenerFotoPerfil(telefono) {
    const numero = normalizarTelefono(telefono);
    const contacto = await WhatsappContacto.findOne({ telefono: numero }).select('jid').lean();
    if (!contacto?.jid) return '';
    return obtenerFotoPerfilWhatsApp(numero, contacto.jid, socket, true);
}

function normalizarJidWA(value) {
    if (typeof value !== 'string' || !value) return '';
    const jidNormalizedUser = baileysApi?.jidNormalizedUser;
    if (typeof jidNormalizedUser === 'function') {
        try {
            return jidNormalizedUser(value);
        } catch (error) {
            console.warn('[WhatsApp] No se pudo normalizar un JID:', error.message);
        }
    }
    return value.replace(/:\d+(?=@)/, '');
}

async function resolverRemitenteWA(message, socketWA) {
    const key = message.key || {};
    const remoteJid = normalizarJidWA(key.remoteJid);
    if (remoteJid === 'status@broadcast'
        || remoteJid.endsWith('@g.us')
        || remoteJid.endsWith('@newsletter')) return null;

    for (const alternateJid of [key.remoteJidAlt, key.participantAlt]) {
        const jid = normalizarJidWA(alternateJid);
        const telefono = jidATelefono(jid);
        if (telefono) return { telefono, jid };
    }

    if (remoteJid.endsWith('@lid')) {
        try {
            const mappedJid = normalizarJidWA(
                await socketWA.signalRepository?.lidMapping?.getPNForLID?.(remoteJid)
            );
            const telefono = jidATelefono(mappedJid);
            if (telefono) return { telefono, jid: mappedJid };
        } catch (error) {
            console.warn('[WhatsApp] No se pudo resolver el teléfono para el LID:', error.message);
        }
        return { telefono: `lid_${remoteJid.split('@')[0]}`, jid: remoteJid };
    }

    const telefono = jidATelefono(remoteJid);
    return telefono ? { telefono, jid: remoteJid } : null;
}

function convertirTimestampWA(raw) {
    if (raw instanceof Date) {
        return Number.isNaN(raw.getTime()) ? null : raw;
    }
    if (!raw) return null;
    let segundos = null;
    if (typeof raw === 'number') {
        segundos = raw;
    } else if (typeof raw === 'string' && /^\d+$/.test(raw)) {
        segundos = Number(raw);
    } else if (typeof raw?.toNumber === 'function') {
        segundos = raw.toNumber();
    } else if (typeof raw?.low === 'number') {
        segundos = (raw.high ? raw.high * 4294967296 : 0) + (raw.low >>> 0);
    }
    if (Number.isFinite(segundos) && segundos > 1000000000) {
        return new Date(segundos * 1000);
    }
    return null;
}

function extraerFechaMensajeWA(message, conversationTimestamp) {
    return convertirTimestampWA(message?.messageTimestamp)
        || convertirTimestampWA(conversationTimestamp ?? message?.chat?.conversationTimestamp)
        || new Date();
}

function extraerRawKeyWA(key = {}) {
    return {
        remoteJid: key.remoteJid || '',
        remoteJidAlt: key.remoteJidAlt || '',
        id: key.id || '',
        fromMe: key.fromMe === true,
        participant: key.participant || '',
        participantAlt: key.participantAlt || ''
    };
}

function encontrarContextInfoWA(payload, depth = 0) {
    if (!payload || typeof payload !== 'object' || depth > 5
        || Buffer.isBuffer(payload) || payload instanceof Uint8Array) return null;
    if (payload.contextInfo) return payload.contextInfo;
    if (payload.messageContextInfo?.quotedMessage) return payload.messageContextInfo;
    for (const value of Object.values(payload)) {
        const found = encontrarContextInfoWA(value, depth + 1);
        if (found) return found;
    }
    return null;
}

function extraerCitadoWA(payload) {
    const contextInfo = encontrarContextInfoWA(payload);
    if (!contextInfo?.stanzaId || !contextInfo.quotedMessage) return null;
    return {
        messageId: String(contextInfo.stanzaId),
        remitente: String(
            contextInfo.participant
            || contextInfo.participantAlt
            || contextInfo.remoteJid
            || ''
        ),
        texto: obtenerTexto({ message: contextInfo.quotedMessage }).trim()
    };
}

function obtenerInfoMediaWA(message, payload = obtenerContenidoWhatsApp(message)) {
    const tipos = [
        ['imageMessage', 'imagen', 'image/jpeg'],
        ['audioMessage', 'audio', 'audio/ogg; codecs=opus'],
        ['videoMessage', 'video', 'video/mp4'],
        ['documentMessage', 'documento', 'application/octet-stream'],
        ['stickerMessage', 'sticker', 'image/webp']
    ];
    const tipo = tipos.find(([key]) => payload[key]);
    if (!tipo) return null;
    const [key, mediaTipo, fallbackMime] = tipo;
    const media = payload[key];
    const mimetype = mediaTipo === 'audio'
        ? String(media.mimetype || fallbackMime)
        : mediaTipo === 'sticker'
            ? fallbackMime
            : String(media.mimetype || fallbackMime).toLowerCase();
    const extension = mimetype.split('/')[1]?.split(/[;+]/)[0] || 'bin';
    const defaultName = mediaTipo === 'audio'
        ? `audio_${message.key?.id || Date.now()}.${/mp4/i.test(mimetype) ? 'mp4' : /mpeg/i.test(mimetype) ? 'mp3' : 'ogg'}`
        : mediaTipo === 'video'
            ? `video_${message.key?.id || Date.now()}.${extension}`
            : mediaTipo === 'imagen'
                ? `imagen_${message.key?.id || Date.now()}.${extension}`
                : mediaTipo === 'sticker' ? 'sticker.webp' : 'documento';
    return {
        media,
        mediaTipo,
        mediaNombre: nombreSeguroMedia(media.fileName, defaultName),
        mimetype,
        rawMediaMessage: payload
    };
}

async function prepararMensajeWhatsApp(message, socketWA, opciones = {}) {
    const key = message.key || {};
    const contacto = await resolverRemitenteWA(message, socketWA);
    const payload = obtenerContenidoWhatsApp(message);
    const texto = obtenerTexto(message).trim();
    const messageId = String(key.id || '');
    if (!contacto || !texto || !messageId) return null;

    const fromMe = key.fromMe === true;
    const infoMedia = obtenerInfoMediaWA(message, payload);
    const jidMensaje = normalizarJidWA(key.remoteJid);
    const chatTimestamp = opciones.chatTimestamp
        ?? timestampsConversacionWA.get(jidMensaje)
        ?? timestampsConversacionWA.get(contacto.telefono);
    const nombreContacto = fromMe
        ? nombresContactosWhatsApp.get(contacto.telefono) || ''
        : message.pushName || nombresContactosWhatsApp.get(contacto.telefono)
            || (contacto.telefono.startsWith('lid_') ? 'Prospecto nuevo' : '');
    return {
        telefono: contacto.telefono,
        jid: contacto.jid,
        rawKey: extraerRawKeyWA(key),
        rawMediaMessage: infoMedia?.rawMediaMessage || null,
        nombreContacto: decodificarNombreWA(nombreContacto),
        direccion: fromMe ? 'saliente' : 'entrante',
        texto,
        messageId,
        estadoEnvio: fromMe ? 'enviado' : 'recibido',
        leido: opciones.leido ?? fromMe,
        fecha: extraerFechaMensajeWA(message, chatTimestamp),
        citado: extraerCitadoWA(payload),
        ...(infoMedia ? {
            mediaTipo: infoMedia.mediaTipo,
            mediaNombre: infoMedia.mediaNombre,
            mimetype: infoMedia.mimetype
        } : {})
    };
}

async function guardarMensajeWhatsApp(registro) {
    const pendiente = mensajesEnCurso.get(registro.messageId);
    if (pendiente) return pendiente;

    const setOnInsert = { ...registro };
    if (registro.mediaId) {
        delete setOnInsert.mediaId;
        delete setOnInsert.mediaTipo;
        delete setOnInsert.mediaNombre;
        delete setOnInsert.mimetype;
        delete setOnInsert.rawKey;
        delete setOnInsert.rawMediaMessage;
    }
    const update = { $setOnInsert: setOnInsert };
    if (registro.mediaId) {
        update.$set = {
            mediaId: registro.mediaId,
            mediaTipo: registro.mediaTipo,
            mediaNombre: registro.mediaNombre,
            mimetype: registro.mimetype,
            rawKey: registro.rawKey,
            rawMediaMessage: registro.rawMediaMessage
        };
    }
    const escritura = WhatsappMensaje.findOneAndUpdate(
        { messageId: registro.messageId },
        update,
        { new: true, upsert: true, setDefaultsOnInsert: true }
    ).lean().exec();
    mensajesEnCurso.set(registro.messageId, escritura);
    try {
        return await escritura;
    } finally {
        if (mensajesEnCurso.get(registro.messageId) === escritura) {
            mensajesEnCurso.delete(registro.messageId);
        }
    }
}

async function limitarMensajesWhatsApp(telefono) {
    const antiguos = await WhatsappMensaje.find({ telefono })
        .sort({ fecha: -1, _id: -1 })
        .skip(30)
        .select('_id')
        .lean();
    if (antiguos.length) {
        await WhatsappMensaje.deleteMany({ _id: { $in: antiguos.map(mensaje => mensaje._id) } });
    }
}

async function solicitarHistorialPrevioChat(telefono) {
    const telefonoNormalizado = normalizarTelefono(telefono);
    const socketWA = socket;
    if (!socketWA || typeof socketWA.fetchMessageHistory !== 'function') return null;
    const pendiente = historialesEnCurso.get(telefonoNormalizado);
    if (pendiente) return pendiente;
    const ultimaSolicitud = historialSolicitadoEn.get(telefonoNormalizado) || 0;
    if (Date.now() - ultimaSolicitud < 60_000) return null;

    const tarea = (async () => {
        const oldestMsg = await WhatsappMensaje.findOne({ telefono: telefonoNormalizado })
            .sort({ fecha: 1, _id: 1 })
            .select('messageId jid direccion fecha')
            .lean();
        if (!oldestMsg?.messageId || !oldestMsg.jid) return null;
        const timestamp = Math.floor(new Date(oldestMsg.fecha).getTime() / 1000);
        if (!Number.isFinite(timestamp) || timestamp <= 0) return null;
        if (socket !== socketWA) return null;
        const result = await socketWA.fetchMessageHistory(30, {
            remoteJid: oldestMsg.jid,
            id: oldestMsg.messageId,
            fromMe: oldestMsg.direccion === 'saliente'
        }, timestamp);
        historialSolicitadoEn.set(telefonoNormalizado, Date.now());
        return result;
    })();

    historialesEnCurso.set(telefonoNormalizado, tarea);
    try {
        return await tarea;
    } catch (error) {
        console.warn('[WhatsApp] No se pudo solicitar el historial previo:', error.message);
        return null;
    } finally {
        if (historialesEnCurso.get(telefonoNormalizado) === tarea) {
            historialesEnCurso.delete(telefonoNormalizado);
        }
    }
}

async function obtenerTelefonosChatsRecientes(limit = 30) {
    const recientes = await WhatsappMensaje.aggregate([
        { $sort: { fecha: -1 } },
        { $group: { _id: '$telefono', fecha: { $first: '$fecha' } } },
        { $sort: { fecha: -1 } },
        { $limit: limit },
        { $project: { telefono: '$_id' } }
    ]);
    return new Set(recientes.map(item => item.telefono));
}

async function actualizarContactosWhatsApp(contacts, socketWA, miConexionId, telefonosConFoto = new Set()) {
    for (const contact of contacts || []) {
        if (miConexionId !== conexionActivaId || socket !== socketWA) return;
        const lidJid = [contact.lid, contact.id, contact.jid]
            .find(value => typeof value === 'string' && value.endsWith('@lid'));
        const pnJid = [contact.phoneNumber, contact.pn, contact.id, contact.jid]
            .find(value => typeof value === 'string' && value.endsWith('@s.whatsapp.net'));
        let telefonoLid = '';
        if (lidJid && pnJid) {
            telefonoLid = `lid_${lidJid.split('@')[0]}`;
            await migrarLidWhatsApp(lidJid, pnJid, miConexionId, socketWA);
            if (miConexionId !== conexionActivaId || socket !== socketWA) return;
        }
        const resuelto = await resolverContactoEvento(contact, socketWA);
        if (miConexionId !== conexionActivaId || socket !== socketWA) return;
        if (!resuelto) continue;
        const nombreWhatsapp = String(contact.name || contact.verifiedName || '').trim();
        const pushName = String(contact.notify || contact.pushName || '').trim();
        const guardado = await guardarContactoWhatsApp({
            ...resuelto,
            nombreWhatsapp,
            pushName
        });
        const nombre = guardado.nombreWhatsapp || guardado.pushName;
        if (nombre) {
            await WhatsappMensaje.updateMany(
                { telefono: resuelto.telefono },
                { $set: { nombreContacto: nombre } }
            );
        }
        if (telefonosConFoto.has(resuelto.telefono) || telefonosConFoto.has(telefonoLid)) {
            const fotoUrl = await obtenerFotoPerfilWhatsApp(resuelto.telefono, guardado.jid, socketWA);
            if (miConexionId !== conexionActivaId || socket !== socketWA) return;
            emitirSocketWA('whatsapp:contacto', {
                telefono: resuelto.telefono,
                nombreWhatsapp: guardado.nombreWhatsapp,
                pushName: guardado.pushName,
                fotoUrl
            });
        }
    }
}

async function cargarBaileys() {
    if (baileysApi) return baileysApi;
    const baileys = await import('@whiskeysockets/baileys');
    const makeWASocket = baileys.default?.default || baileys.default || baileys.makeWASocket;
    if (typeof makeWASocket !== 'function') {
        throw new Error('No se pudo resolver makeWASocket desde Baileys.');
    }
    baileysApi = { ...baileys, makeWASocket };
    return baileysApi;
}

function normalizarVistasBuffer(value) {
    if (ArrayBuffer.isView(value)) {
        return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    }
    if (value instanceof ArrayBuffer) return Buffer.from(value);
    if (Array.isArray(value)) return value.map(normalizarVistasBuffer);
    if (!value || typeof value !== 'object' || value instanceof Date) return value;

    const copia = Object.create(Object.getPrototypeOf(value));
    for (const [key, nestedValue] of Object.entries(value)) {
        copia[key] = normalizarVistasBuffer(nestedValue);
    }
    return copia;
}

function serializarAuth(value, BufferJSON) {
    return JSON.stringify(normalizarVistasBuffer(value), BufferJSON.replacer);
}

function deserializarAuth(data, BufferJSON) {
    return normalizarVistasBuffer(JSON.parse(data, BufferJSON.reviver));
}

async function crearEstadoAuthMongo(BufferJSON, initAuthCreds, proto, makeCacheableSignalKeyStore) {
    const docCreds = await WhatsappAuth.findById('creds').lean();
    const creds = docCreds ? deserializarAuth(docCreds.data, BufferJSON) : initAuthCreds();
    let writeQueue = Promise.resolve();
    const encolarEscritura = operacion => {
        const escritura = writeQueue.then(operacion);
        writeQueue = escritura.catch(error => {
            console.error('[WhatsApp] No se pudo guardar el estado de autenticación:', error.message);
        });
        return escritura;
    };
    const escribirDato = (_id, data) => encolarEscritura(() => WhatsappAuth.updateOne(
        { _id },
        { $set: { data } },
        { upsert: true }
    ));
    const eliminarDato = _id => encolarEscritura(() => WhatsappAuth.deleteOne({ _id }));
    const rawKeys = {
        async get(type, ids) {
            const idsMongo = ids.map(id => `key:${type}:${id}`);
            const docs = await WhatsappAuth.find({ _id: { $in: idsMongo } }).lean();
            const byId = new Map(docs.map(doc => [doc._id, doc.data]));
            return ids.reduce((result, id) => {
                const data = byId.get(`key:${type}:${id}`);
                if (data !== undefined) {
                    const value = deserializarAuth(data, BufferJSON);
                    result[id] = type === 'app-state-sync-key'
                        ? proto.Message.AppStateSyncKeyData.fromObject(value)
                        : value;
                }
                return result;
            }, {});
        },
        async set(data) {
            const writes = [];
            for (const [type, records] of Object.entries(data)) {
                for (const [id, value] of Object.entries(records || {})) {
                    const _id = `key:${type}:${id}`;
                    if (value === null || value === undefined) {
                        writes.push(eliminarDato(_id));
                    } else {
                        writes.push(escribirDato(_id, serializarAuth(value, BufferJSON)));
                    }
                }
            }
            await Promise.all(writes);
        }
    };
    return {
        state: {
            creds,
            keys: makeCacheableSignalKeyStore(rawKeys, pino({ level: 'silent' }))
        },
        saveCreds: () => escribirDato('creds', serializarAuth(creds, BufferJSON)).catch(() => undefined),
        esperarEscriturasPendientes: () => writeQueue
    };
}

function programarReconexion(delayMs = 1500) {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    if (suppressReconnect) return;
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        inicializarWhatsApp().catch(error => {
            console.error('[WhatsApp] No se pudo reconectar:', error.message);
            actualizarEstado('disconnected', false, { qr: null });
            programarReconexion(Math.min(delayMs * 2, 30000));
        });
    }, delayMs);
}

function detenerReintentos428() {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    ultimoQrDataUrl = null;
    estado = { ...estado, status: 'disconnected', connected: false, qr: null };
    estadoActual = 'desconectado';
    emitirEstado();
}

function obtenerTexto(message) {
    const payload = obtenerContenidoWhatsApp(message);
    const texto = payload.conversation
        || payload.extendedTextMessage?.text
        || payload.imageMessage?.caption
        || payload.audioMessage?.caption
        || payload.videoMessage?.caption
        || payload.documentMessage?.caption
        || '';
    if (String(texto).trim()) return String(texto).trim();
    if (!payload || typeof payload !== 'object') return '';

    if (payload.stickerMessage) return '[Sticker]';
    if (payload.audioMessage) return '[Audio recibido]';
    if (payload.videoMessage) {
        return String(payload.videoMessage.caption || '').trim() || '[Video recibido]';
    }
    if (payload.imageMessage) {
        return String(payload.imageMessage.caption || '').trim() || '[Imagen recibida]';
    }
    if (payload.documentMessage) {
        return String(payload.documentMessage.caption || '').trim()
            || String(payload.documentMessage.fileName || '').trim()
            || '[Documento recibido]';
    }
    if (payload.locationMessage || payload.liveLocationMessage) return '[Ubicación recibida]';
    if (payload.contactMessage || payload.contactsArrayMessage) return '[Contacto recibido]';
    if (payload.reactionMessage) {
        return `[Reacción: ${String(payload.reactionMessage.text || '').trim() || '👍'}]`;
    }

    const internalOnlyKeys = new Set([
        'senderKeyDistributionMessage',
        'protocolMessage',
        'messageContextInfo'
    ]);
    const tieneContenido = Object.keys(payload).some(
        key => !internalOnlyKeys.has(key) && payload[key] != null
    );
    return tieneContenido ? '[Mensaje recibido]' : '';
}

function obtenerContenidoWhatsApp(message) {
    let payload = message.message || {};
    for (let depth = 0; depth < 8; depth += 1) {
        const nested = payload.ephemeralMessage?.message
            || payload.viewOnceMessage?.message
            || payload.viewOnceMessageV2?.message
            || payload.documentWithCaptionMessage?.message
            || payload.editedMessage?.message;
        if (!nested) break;
        payload = nested;
    }
    return payload;
}

function nombreSeguroMedia(value, fallback) {
    return String(value || fallback)
        .split(/[\\/]/)
        .pop()
        .replace(/[\u0000-\u001f]/g, '')
        .slice(0, 255) || fallback;
}

async function guardarMediaEntranteWhatsApp(message, downloadMediaMessage, socketWA) {
    const payload = obtenerContenidoWhatsApp(message);
    const infoMedia = obtenerInfoMediaWA(message, payload);
    if (!infoMedia) return null;

    const hintedSize = typeof infoMedia.media.fileLength?.toNumber === 'function'
        ? infoMedia.media.fileLength.toNumber()
        : Number(infoMedia.media.fileLength);
    if (Number.isFinite(hintedSize) && hintedSize > MAX_MEDIA_BYTES) {
        console.warn('[WhatsApp] Se omitió un archivo entrante mayor a 10 MB.');
        return null;
    }

    let buffer;
    try {
        buffer = await downloadMediaMessage(message, 'buffer', {}, {
            logger: waMediaLogger,
            reuploadRequest: socketWA.updateMediaMessage
        });
    } catch (error) {
        console.error('[WhatsApp] No se pudo descargar un archivo entrante:', error.message);
        return null;
    }
    if (!Buffer.isBuffer(buffer)) {
        console.error('[WhatsApp] Baileys no devolvió un buffer multimedia válido.');
        return null;
    }
    if (buffer.length > MAX_MEDIA_BYTES) {
        console.warn('[WhatsApp] Se omitió un archivo entrante mayor a 10 MB.');
        return null;
    }

    let mimetype = infoMedia.mimetype;
    const header = buffer.subarray(0, 4).toString('ascii');
    if (infoMedia.mediaTipo === 'audio') {
        console.log('[WhatsApp][AUDIO]', { bytes: buffer.length, header });
        if (header === 'OggS') {
            mimetype = 'audio/ogg; codecs=opus';
        } else if (buffer.subarray(4, 8).toString('ascii') === 'ftyp') {
            mimetype = 'audio/mp4';
        }
    } else if (infoMedia.mediaTipo === 'video'
        && buffer.subarray(4, 8).toString('ascii') === 'ftyp') {
        mimetype = 'video/mp4';
    }
    const extension = mimetype.includes('/')
        ? mimetype.split('/')[1].split(/[;+]/)[0]
        : 'bin';
    const fileNameHint = infoMedia.mediaTipo === 'audio'
        ? `audio_${message.key?.id || Date.now()}.${extension}`
        : infoMedia.mediaNombre;
    const fileName = nombreSeguroMedia(
        fileNameHint,
        `${infoMedia.mediaTipo}_${Date.now()}.${extension}`
    );
    const guardado = await WhatsappMedia.create({
        fileName,
        mimetype,
        size: buffer.length,
        data: buffer
    });
    return {
        mediaId: guardado._id,
        mediaTipo: infoMedia.mediaTipo,
        mediaNombre: fileName,
        mimetype,
        rawKey: extraerRawKeyWA(message.key),
        rawMediaMessage: payload
    };
}

function mensajeConContactoWhatsApp(mensaje, contacto) {
    const nombreWhatsapp = contacto?.nombreWhatsapp || '';
    const pushName = contacto?.pushName || '';
    const data = typeof mensaje?.toObject === 'function' ? mensaje.toObject() : { ...mensaje };
    delete data.rawKey;
    delete data.rawMediaMessage;
    return {
        ...data,
        nombreWhatsapp,
        pushName,
        nombreMostrar: nombreWhatsapp || pushName || mensaje.nombreContacto || mensaje.telefono,
        fotoUrl: contacto?.fotoUrl || ''
    };
}

function buscarEventoEspecialWhatsApp(message) {
    let payload = message.message || {};
    for (let depth = 0; depth < 8; depth += 1) {
        const protocol = payload.protocolMessage;
        if (protocol?.type === 0) {
            return { tipo: 'eliminacion', messageId: protocol.key?.id };
        }
        if (protocol?.editedMessage) {
            return {
                tipo: 'edicion',
                messageId: protocol.key?.id,
                message: protocol.editedMessage
            };
        }
        if (payload.editedMessage) {
            return {
                tipo: 'edicion',
                messageId: payload.editedMessage.key?.id || message.key?.id,
                message: payload.editedMessage.message || payload.editedMessage
            };
        }
        const nested = payload.ephemeralMessage?.message
            || payload.viewOnceMessage?.message
            || payload.viewOnceMessageV2?.message
            || payload.documentWithCaptionMessage?.message;
        if (!nested) break;
        payload = nested;
    }
    return null;
}

function esEventoEspecialWhatsApp(message) {
    return Boolean(
        obtenerContenidoWhatsApp(message).reactionMessage
        || buscarEventoEspecialWhatsApp(message)
    );
}

async function emitirMensajeActualizadoWA(mensaje) {
    if (mensaje) emitirSocketWA('whatsapp:mensaje_actualizado', mensajeConContactoWhatsApp(mensaje));
    return mensaje;
}

async function procesarEventoEspecialWhatsApp(message) {
    const payload = obtenerContenidoWhatsApp(message);
    if (payload.reactionMessage) {
        const reaccion = payload.reactionMessage;
        const targetId = String(reaccion.key?.id || '');
        if (!targetId) return true;
        const autor = message.key?.fromMe
            ? 'me'
            : String(message.key?.participant || message.key?.participantAlt || message.key?.remoteJid || '');
        const emoji = String(reaccion.text || '').trim();
        await WhatsappMensaje.updateOne(
            { messageId: targetId },
            { $pull: { reacciones: { de: autor } } }
        );
        if (emoji) {
            await WhatsappMensaje.updateOne(
                { messageId: targetId },
                { $push: { reacciones: { emoji, de: autor } } }
            );
        }
        await emitirMensajeActualizadoWA(await WhatsappMensaje.findOne({ messageId: targetId }).lean());
        return true;
    }

    const evento = buscarEventoEspecialWhatsApp(message);
    if (!evento) return false;
    const targetId = String(evento.messageId || '');
    if (!targetId) return true;
    if (evento.tipo === 'eliminacion') {
        await WhatsappMensaje.findOneAndUpdate(
            { messageId: targetId },
            { $set: { eliminado: true, eliminadoTexto: '🚫 Este mensaje fue eliminado' } },
            { new: true }
        ).lean().then(emitirMensajeActualizadoWA);
        return true;
    }
    const texto = obtenerTexto({ message: evento.message }).trim();
    if (!texto) return true;
    await WhatsappMensaje.findOneAndUpdate(
        { messageId: targetId },
        { $set: { texto, editado: true } },
        { new: true }
    ).lean().then(emitirMensajeActualizadoWA);
    return true;
}

async function procesarMensajeEntranteWhatsApp(message, socketWA, miConexionId, downloadMediaMessage, opciones = {}) {
    const messageId = String(message.key?.id || '');
    if (!messageId) return null;
    const pendiente = procesosMensajeEnCurso.get(messageId);
    if (pendiente) return pendiente;

    const tarea = (async () => {
        const registro = await prepararMensajeWhatsApp(message, socketWA, opciones);
        if (!registro || miConexionId !== conexionActivaId || socket !== socketWA) return null;
        if (opciones.leido === true) {
            await WhatsappMensaje.updateOne(
                { messageId },
                { $set: { leido: true, fecha: registro.fecha } }
            );
        }

        const pushName = String(
            message.pushName || (registro.telefono.startsWith('lid_') ? 'Prospecto nuevo' : '')
        ).trim();
        const contacto = await guardarContactoWhatsApp({
            telefono: registro.telefono,
            jid: registro.jid,
            pushName
        });
        if (miConexionId !== conexionActivaId || socket !== socketWA) return null;

        const existente = await WhatsappMensaje.findOne({ messageId })
            .select('mediaId')
            .lean();
        if (miConexionId !== conexionActivaId || socket !== socketWA) return null;
        if (existente?.mediaId) return null;

        const guardado = await guardarMensajeWhatsApp(registro);
        if (miConexionId !== conexionActivaId || socket !== socketWA) return null;
        const notificar = !existente;
        if (notificar) emitirSocketWA('whatsapp:mensaje', mensajeConContactoWhatsApp(guardado, contacto));

        obtenerFotoPerfilWhatsApp(registro.telefono, registro.jid, socketWA)
            .then(fotoUrl => {
                if (miConexionId !== conexionActivaId || socket !== socketWA) return;
                contacto.fotoUrl = fotoUrl;
                emitirSocketWA('whatsapp:contacto', {
                    telefono: registro.telefono,
                    nombreWhatsapp: contacto.nombreWhatsapp,
                    pushName: contacto.pushName,
                    fotoUrl
                });
            })
            .catch(error => console.error('[WhatsApp] No se pudo actualizar la foto de perfil:', error.message));

        let media;
        try {
            media = await guardarMediaEntranteWhatsApp(message, downloadMediaMessage, socketWA);
        } catch (error) {
            if (!obtenerContenidoWhatsApp(message).stickerMessage) throw error;
            console.error('[WhatsApp] No se pudo guardar la vista previa del sticker:', error.message);
            return guardado;
        }
        if (!media || miConexionId !== conexionActivaId || socket !== socketWA) return guardado;

        const actualizado = await guardarMensajeWhatsApp({ ...registro, ...media });
        if (miConexionId !== conexionActivaId || socket !== socketWA) return actualizado;
        emitirSocketWA('whatsapp:mensaje_actualizado', {
            ...mensajeConContactoWhatsApp(actualizado, contacto),
            actualizacionMedia: true
        });
        return actualizado;
    })();

    procesosMensajeEnCurso.set(messageId, tarea);
    try {
        return await tarea;
    } finally {
        if (procesosMensajeEnCurso.get(messageId) === tarea) {
            procesosMensajeEnCurso.delete(messageId);
        }
    }
}

async function procesarMensajeDesdeCelularWhatsApp(message, socketWA, miConexionId, downloadMediaMessage, opciones = {}) {
    const messageId = String(message.key?.id || '');
    if (!messageId) return null;
    const pendiente = procesosMensajeEnCurso.get(messageId);
    if (pendiente) return pendiente;

    const tarea = (async () => {
        if (miConexionId !== conexionActivaId || socket !== socketWA) return null;
        if (consumirIdEnviadoDesdeApp(messageId)) return null;

        const registro = await prepararMensajeWhatsApp(message, socketWA, opciones);
        if (!registro || message.key?.fromMe !== true) return null;
        if (consumirIdEnviadoDesdeApp(messageId)) return null;
        if (opciones.leido === true) {
            await WhatsappMensaje.updateOne(
                { messageId },
                { $set: { leido: true, fecha: registro.fecha } }
            );
        }
        const existente = await WhatsappMensaje.findOne({ messageId }).lean();
        if (existente?.mediaId || (existente && !registro.mediaTipo)) return null;
        if (consumirIdEnviadoDesdeApp(messageId)) return null;
        registro.origen = 'celular';

        const guardado = existente || await guardarMensajeWhatsApp(registro);
        if (miConexionId !== conexionActivaId || socket !== socketWA) return null;
        if (!existente) emitirSocketWA('whatsapp:mensaje', mensajeConContactoWhatsApp(guardado));

        const media = await guardarMediaEntranteWhatsApp(message, downloadMediaMessage, socketWA);
        if (!media || miConexionId !== conexionActivaId || socket !== socketWA) return guardado;
        const actualizado = await guardarMensajeWhatsApp({ ...registro, ...media });
        if (miConexionId !== conexionActivaId || socket !== socketWA) return actualizado;
        emitirSocketWA('whatsapp:mensaje_actualizado', {
            ...mensajeConContactoWhatsApp(actualizado),
            actualizacionMedia: true
        });
        return actualizado;
    })();

    procesosMensajeEnCurso.set(messageId, tarea);
    try {
        return await tarea;
    } finally {
        if (procesosMensajeEnCurso.get(messageId) === tarea) {
            procesosMensajeEnCurso.delete(messageId);
        }
    }
}

async function conectarSocket(miConexionId, waVersion) {
    if (socket && socketConexionId === miConexionId && ['connecting', 'qr', 'connected'].includes(estado.status)) return socket;
    if (connectionPromise && connectionPromiseId === miConexionId) return connectionPromise;

    connectionPromise = (async () => {
        const {
            makeWASocket,
            BufferJSON,
            initAuthCreds,
            DisconnectReason,
            proto,
            Browsers,
            makeCacheableSignalKeyStore,
            downloadMediaMessage
        } = await cargarBaileys();
        if (miConexionId !== conexionActivaId) return null;
        const authState = await crearEstadoAuthMongo(
            BufferJSON,
            initAuthCreds,
            proto,
            makeCacheableSignalKeyStore
        );
        if (miConexionId !== conexionActivaId) return null;
        authStateMongo = authState;
        const { state, saveCreds } = authState;
        const nuevoSocket = makeWASocket({
            auth: state,
            ...(waVersion ? { version: waVersion } : {}),
            browser: Browsers.ubuntu('Chrome'),
            syncFullHistory: false,
            markOnlineOnConnect: false,
            keepAliveIntervalMs: 25000,
            connectTimeoutMs: 60000,
            printQRInTerminal: false,
            logger: pino({ level: 'silent' })
        });
        socket = nuevoSocket;
        socketConexionId = miConexionId;
        actualizarEstado('connecting', false, { qr: null });
        nuevoSocket.ev.on('creds.update', () => {
            if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
            return saveCreds();
        });
        nuevoSocket.ev.on('connection.update', async update => {
            if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
            if (update.qr) {
                try {
                    const qr = await qrcode.toDataURL(update.qr);
                    if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
                    fallosConsecutivos428 = 0;
                    limpiezas428SinQr = 0;
                    ultimoQrDataUrl = qr;
                    estadoActual = 'qr';
                    actualizarEstado('qr', false, { qr });
                    emitirSocketWA('whatsapp:qr', { qr });
                } catch (error) {
                    if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
                    console.error('[WhatsApp] No se pudo generar el QR:', error.message);
                }
            }
            if (update.connection === 'open') {
                if (reconnectTimer) clearTimeout(reconnectTimer);
                reconnectTimer = null;
                fallosConsecutivos428 = 0;
                limpiezas428SinQr = 0;
                ultimoQrDataUrl = null;
                actualizarEstado('connected', true, { qr: null });
                console.log('[WhatsApp] Conectado.');
            } else if (update.connection === 'close') {
                socket = null;
                socketConexionId = null;
                const lastDisconnect = update.lastDisconnect;
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                console.log('[WhatsApp] Conexión cerrada. Código:', statusCode, lastDisconnect?.error?.message || '');
                console.log('[WhatsApp] Detalle cierre:', {
                    statusCode,
                    registered: Boolean(state?.creds?.registered),
                    mensaje: lastDisconnect?.error?.message,
                    data: lastDisconnect?.error?.data || lastDisconnect?.error?.output?.payload
                });

                if (statusCode === DisconnectReason.loggedOut) {
                    const desconexionId = ++conexionActivaId;
                    fallosConsecutivos428 = 0;
                    limpiezas428SinQr = 0;
                    try {
                        await authState.esperarEscriturasPendientes();
                        if (conexionActivaId !== desconexionId || socket !== null) return;
                        await WhatsappAuth.deleteMany({});
                        if (conexionActivaId !== desconexionId || socket !== null) return;
                        ultimoQrDataUrl = null;
                        actualizarEstado('disconnected', false, { qr: null });
                        programarReconexion(2500);
                    } catch (error) {
                        console.error('[WhatsApp] No se pudieron limpiar las credenciales cerradas:', error.message);
                    }
                    return;
                }

                if (statusCode === 428
                    || (DisconnectReason.connectionClosed !== undefined
                        && statusCode === DisconnectReason.connectionClosed)) {
                    fallosConsecutivos428 += 1;
                    if (fallosConsecutivos428 >= 5) {
                        conexionActivaId += 1;
                        console.error('[WhatsApp] Se detuvieron los reintentos tras cinco cierres 428.');
                        detenerReintentos428();
                        return;
                    }
                    if (fallosConsecutivos428 >= 2) {
                        const desconexionId = ++conexionActivaId;
                        try {
                            await authState.esperarEscriturasPendientes();
                            if (conexionActivaId !== desconexionId || socket !== null) return;
                            await WhatsappAuth.deleteMany({});
                            if (conexionActivaId !== desconexionId || socket !== null) return;
                            const restantes = await WhatsappAuth.countDocuments({});
                            console.log('[WhatsApp] Documentos restantes en WhatsappAuth tras limpiar:', restantes);
                            if (conexionActivaId !== desconexionId || socket !== null) return;
                            if (restantes > 0) {
                                throw new Error('Las credenciales de WhatsApp no se pudieron eliminar por completo.');
                            }
                            fallosConsecutivos428 = 0;
                            ultimoQrDataUrl = null;
                            actualizarEstado('disconnected', false, { qr: null });
                            limpiezas428SinQr += 1;
                            if (limpiezas428SinQr >= 5) {
                                console.error('[WhatsApp] Se detuvieron los reintentos tras cinco limpiezas sin generar QR.');
                                detenerReintentos428();
                                return;
                            }
                            programarReconexion(2500);
                        } catch (error) {
                            console.error('[WhatsApp] No se pudieron limpiar las credenciales tras errores 428:', error.message);
                        }
                        return;
                    }
                }

                if (statusCode === DisconnectReason.restartRequired) {
                    actualizarEstado('connecting', false, { qr: null });
                    await authState.esperarEscriturasPendientes();
                    if (miConexionId !== conexionActivaId || socket !== null) return;
                    programarReconexion(800);
                    return;
                }

                if (statusCode === 440) {
                    actualizarEstado('disconnected', false, { qr: null });
                    programarReconexion(10000);
                    return;
                }

                const registered = state.creds.registered === true;
                const qrRefsExpired = state.creds.registered !== true
                    && /QR refs attempts ended/i.test(lastDisconnect?.error?.message || '');
                actualizarEstado('disconnected', false, { qr: null });
                if ((statusCode === DisconnectReason.timedOut && !registered) || qrRefsExpired) {
                    await authState.esperarEscriturasPendientes();
                    if (miConexionId !== conexionActivaId || socket !== null) return;
                    try {
                        await WhatsappAuth.deleteMany({});
                    } catch (error) {
                        console.error('[WhatsApp] No se pudo limpiar el estado tras expirar el QR:', error.message);
                    }
                    programarReconexion(2000);
                    return;
                }
                programarReconexion(4000);
            }
        });
        nuevoSocket.ev.on('messages.upsert', async ({ messages, type }) => {
            if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
            if (type !== 'notify' && type !== 'append') return;
            const telefonos = new Set();
            for (const message of messages || []) {
                if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
                const fromMe = message.key?.fromMe === true;
                const messageId = String(message.key?.id || '');
                try {
                    if (await procesarEventoEspecialWhatsApp(message)) continue;
                    if (fromMe && messageId && consumirIdEnviadoDesdeApp(messageId)) continue;
                    if (fromMe && messageId) {
                        const existente = await WhatsappMensaje.findOne({ messageId })
                            .select('mediaId')
                            .lean();
                        if (existente?.mediaId || (existente && !obtenerInfoMediaWA(message))) continue;
                    }
                    if (fromMe && messageId && consumirIdEnviadoDesdeApp(messageId)) continue;
                    const guardado = fromMe
                        ? await procesarMensajeDesdeCelularWhatsApp(
                            message,
                            nuevoSocket,
                            miConexionId,
                            downloadMediaMessage,
                            type === 'append' ? { leido: true } : {}
                        )
                        : await procesarMensajeEntranteWhatsApp(
                            message,
                            nuevoSocket,
                            miConexionId,
                            downloadMediaMessage,
                            type === 'append' ? { leido: true } : {}
                        );
                    if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
                        if (guardado) {
                            telefonos.add(guardado.telefono);
                            if (!fromMe) {
                                WhatsappMensaje.countDocuments({ telefono: guardado.telefono })
                                    .then(count => count < 5
                                        ? solicitarHistorialPrevioChat(guardado.telefono)
                                        : null)
                                    .catch(error => console.error(
                                        '[WhatsApp] No se pudo comprobar el tamaño del historial:',
                                        error.message
                                    ));
                        }
                        }
                } catch (error) {
                    if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
                    console.error('[WhatsApp] No se pudo guardar mensaje entrante:', error.message);
                }
            }
            try {
                for (const telefono of telefonos) {
                    await limitarMensajesWhatsApp(telefono);
                }
            } catch (error) {
                if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
                console.error('[WhatsApp] No se pudo limitar el historial reciente:', error.message);
            }
        });
        nuevoSocket.ev.on('messages.update', async updates => {
            if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
            for (const item of updates || []) {
                if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
                try {
                    const message = { key: item.key || {}, message: item.update?.message || {} };
                    await procesarEventoEspecialWhatsApp(message);
                    const messageId = String(item.key?.id || '');
                    const status = Number(item.update?.status);
                    const ack = status === 4 ? 3 : status === 3 ? 2 : 0;
                    if (!messageId || !ack) continue;
                    const actualizado = await WhatsappMensaje.findOneAndUpdate(
                        { messageId },
                        { $max: { ack } },
                        { new: true }
                    ).lean();
                    await emitirMensajeActualizadoWA(actualizado);
                } catch (error) {
                    if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
                    console.error('[WhatsApp] No se pudo aplicar una actualización de mensaje:', error.message);
                }
            }
        });
        nuevoSocket.ev.on('contacts.upsert', async contacts => {
            if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
            try {
                await actualizarContactosWhatsApp(
                    contacts,
                    nuevoSocket,
                    miConexionId,
                    await obtenerTelefonosChatsRecientes()
                );
            } catch (error) {
                console.error('[WhatsApp] No se pudieron actualizar los contactos:', error.message);
            }
        });
        nuevoSocket.ev.on('lid-mapping.update', async mapping => {
            if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
            const mappings = Array.isArray(mapping) ? mapping : [mapping];
            try {
                for (const item of mappings) {
                    if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
                    if (item?.lid && item?.pn) {
                        await migrarLidWhatsApp(item.lid, item.pn, miConexionId, nuevoSocket);
                    }
                }
            } catch (error) {
                if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
                console.error('[WhatsApp] No se pudo migrar el historial LID:', error.message);
            }
        });
        nuevoSocket.ev.on('contacts.update', async contacts => {
            if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
            try {
                await actualizarContactosWhatsApp(
                    contacts,
                    nuevoSocket,
                    miConexionId,
                    await obtenerTelefonosChatsRecientes()
                );
            } catch (error) {
                console.error('[WhatsApp] No se pudieron actualizar los contactos:', error.message);
            }
        });
        nuevoSocket.ev.on('messaging-history.set', async ({
            chats = [],
            messages = [],
            contacts = []
        } = {}) => {
            if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
            try {
                const jidIgnorado = jid => typeof jid === 'string'
                    && (jid === 'status@broadcast'
                        || jid.endsWith('@g.us')
                        || jid.endsWith('@newsletter'));
                const contactosChats = chats
                    .filter(chat => !jidIgnorado(chat.id || chat.jid || chat.remoteJid))
                    .map(chat => ({
                        id: chat.id || chat.jid || chat.remoteJid,
                        jid: chat.jid || chat.id || chat.remoteJid,
                        lid: chat.lid,
                        phoneNumber: chat.phoneNumber || chat.pn,
                        name: chat.name || chat.subject || chat.displayName || '',
                        notify: chat.name || chat.displayName || ''
                    }));
                const contactosValidos = contacts.filter(contact => !jidIgnorado(
                    contact.id || contact.jid || contact.remoteJid
                ));
                await actualizarContactosWhatsApp(
                    [...contactosValidos, ...contactosChats],
                    nuevoSocket,
                    miConexionId
                );
                const chatsPorTelefono = new Map();
                for (const chat of chats) {
                    const chatJid = normalizarJidWA(chat.jid || chat.id || chat.remoteJid);
                    if (jidIgnorado(chatJid)) continue;
                    let jidAlterno;
                    try {
                        const phoneNumber = chat.phoneNumber || chat.pn;
                        if (phoneNumber) jidAlterno = jidParaTelefono(normalizarTelefono(phoneNumber));
                    } catch {
                        jidAlterno = undefined;
                    }
                    const contactoChat = await resolverRemitenteWA({
                        key: { remoteJid: chatJid, remoteJidAlt: jidAlterno }
                    }, nuevoSocket);
                    if (!contactoChat) continue;
                    const timestamp = chat.conversationTimestamp;
                    if (timestamp !== undefined && timestamp !== null) {
                        timestampsConversacionWA.set(chatJid, timestamp);
                        timestampsConversacionWA.set(contactoChat.telefono, timestamp);
                    }
                    chatsPorTelefono.set(contactoChat.telefono, {
                        conversationTimestamp: timestamp,
                        unreadCount: Math.max(0, Number(chat.unreadCount) || 0)
                    });
                }
                const porTelefono = new Map();
                const messageIds = new Set();
                const eventosEspeciales = [];
                const mensajesPorId = new Map();
                const fechasMultimedia = new Map();
                const limiteMediaReciente = Date.now() - 14 * 24 * 60 * 60 * 1000;
                let archivosDescargados = 0;
                for (const message of messages) {
                    if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
                    if (esEventoEspecialWhatsApp(message)) {
                        eventosEspeciales.push(message);
                        continue;
                    }
                    const chatJid = normalizarJidWA(message.key?.remoteJid);
                    const chatTimestamp = timestampsConversacionWA.get(chatJid);
                    const fechaMedia = convertirTimestampWA(message.messageTimestamp)
                        || convertirTimestampWA(chatTimestamp);
                    const registro = await prepararMensajeWhatsApp(message, nuevoSocket, {
                        chatTimestamp,
                        leido: true
                    });
                    if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
                    if (!registro || messageIds.has(registro.messageId)) continue;
                    messageIds.add(registro.messageId);
                    mensajesPorId.set(registro.messageId, message);
                    if (registro.mediaTipo && fechaMedia) {
                        fechasMultimedia.set(registro.messageId, fechaMedia);
                    }
                    if (!porTelefono.has(registro.telefono)) porTelefono.set(registro.telefono, []);
                    porTelefono.get(registro.telefono).push(registro);
                }
                const operaciones = [];
                const telefonosHistorial = [];
                for (const [telefono, registros] of porTelefono) {
                    registros.sort((a, b) => a.fecha - b.fecha);
                    let pendientesPorLeer = chatsPorTelefono.get(telefono)?.unreadCount || 0;
                    for (let index = registros.length - 1; index >= 0 && pendientesPorLeer > 0; index -= 1) {
                        if (registros[index].direccion !== 'entrante') continue;
                        registros[index].leido = false;
                        pendientesPorLeer -= 1;
                    }
                    const recientes = registros.slice(-30);
                    for (const registro of recientes) {
                        const fechaMedia = fechasMultimedia.get(registro.messageId);
                        if (!registro.mediaTipo
                            || !fechaMedia
                            || fechaMedia.getTime() < limiteMediaReciente
                            || archivosDescargados >= 25) continue;
                        archivosDescargados += 1;
                        const media = await guardarMediaEntranteWhatsApp(
                            mensajesPorId.get(registro.messageId),
                            downloadMediaMessage,
                            nuevoSocket
                        );
                        if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
                        if (media) Object.assign(registro, media);
                    }
                    for (const registro of recientes) {
                        const {
                            leido,
                            fecha,
                            citado,
                            mediaId,
                            mediaTipo,
                            mediaNombre,
                            mimetype,
                            rawKey,
                            rawMediaMessage,
                            ...registroSinUpdateFields
                        } = registro;
                        const set = { leido, fecha, citado, rawKey, rawMediaMessage };
                        if (mediaTipo) {
                            set.mediaTipo = mediaTipo;
                            set.mediaNombre = mediaNombre;
                            set.mimetype = mimetype;
                        }
                        if (mediaId) set.mediaId = mediaId;
                        operaciones.push({
                            updateOne: {
                                filter: { messageId: registro.messageId },
                                update: {
                                    $setOnInsert: registroSinUpdateFields,
                                    $set: set
                                },
                                upsert: true
                            }
                        });
                    }
                    if (recientes.length) telefonosHistorial.push(telefono);
                }
                if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
                if (operaciones.length) {
                    await WhatsappMensaje.bulkWrite(operaciones, { ordered: false });
                }
                for (const evento of eventosEspeciales) {
                    if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
                    await procesarEventoEspecialWhatsApp(evento);
                }
                for (const telefono of telefonosHistorial) {
                    if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
                    await limitarMensajesWhatsApp(telefono);
                    const [ultimoMensaje, contacto] = await Promise.all([
                        WhatsappMensaje.findOne({ telefono }).sort({ fecha: -1, _id: -1 }).lean(),
                        WhatsappContacto.findOne({ telefono }).lean()
                    ]);
                    if (ultimoMensaje) {
                        emitirSocketWA('whatsapp:mensaje', {
                            ...mensajeConContactoWhatsApp(ultimoMensaje, contacto),
                            actualizacionHistorial: true
                        });
                    }
                }
                emitirSocketWA('whatsapp:historial_actualizado', { telefonos: telefonosHistorial });
            } catch (error) {
                if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
                console.error('[WhatsApp] No se pudo importar el historial reciente:', error.message);
            }
        });
        return nuevoSocket;
    })();
    const promesaActual = connectionPromise;
    connectionPromiseId = miConexionId;

    try {
        return await promesaActual;
    } finally {
        if (connectionPromise === promesaActual) {
            connectionPromise = null;
            connectionPromiseId = null;
        }
    }
}

async function inicializarWhatsApp(socketIo) {
    if (process.env.DISABLE_WHATSAPP === 'true') {
        console.log('⚠️ WhatsApp deshabilitado localmente (DISABLE_WHATSAPP=true)');
        return;
    }

    if (inicializando && inicializacionPromise) return inicializacionPromise;
    inicializando = true;
    const tarea = (async () => {
        const miConexionId = ++conexionActivaId;
        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
        if (socketIo) ioRef = socketIo;
        ultimoQrDataUrl = null;
        actualizarEstado('connecting', false, { qr: null });
        if (socket) {
            const socketAnterior = socket;
            socket = null;
            socketConexionId = null;
            try {
                socketAnterior.ev.removeAllListeners();
            } catch (error) {
                console.warn('[WhatsApp] No se pudieron retirar listeners del socket anterior:', error.message);
            }
            try {
                socketAnterior.end(undefined);
            } catch (error) {
                console.warn('[WhatsApp] No se pudo cerrar el socket anterior:', error.message);
            }
        }
        let waVersion;
        try {
            const { fetchLatestBaileysVersion } = await cargarBaileys();
            const { version, isLatest } = await fetchLatestBaileysVersion();
            if (!Array.isArray(version)) throw new Error('La versión devuelta no es válida.');
            waVersion = version;
            console.log('[WhatsApp] Usando versión WA Web:', version.join('.'), { isLatest });
        } catch (error) {
            console.warn(
                '[WhatsApp] No se pudo consultar fetchLatestBaileysVersion, usando versión por defecto:',
                error.message
            );
        }
        if (miConexionId !== conexionActivaId) return obtenerEstado();
        if (authStateMongo) await authStateMongo.esperarEscriturasPendientes();
        await conectarSocket(miConexionId, waVersion);
        return obtenerEstado();
    })();
    inicializacionPromise = tarea;
    try {
        return await tarea;
    } finally {
        if (inicializacionPromise === tarea) {
            inicializando = false;
            inicializacionPromise = null;
        }
    }
}

async function reconectarWhatsApp(regenerar = false) {
    if (estado.connected && !regenerar) return obtenerEstado();
    fallosConsecutivos428 = 0;
    limpiezas428SinQr = 0;
    if (regenerar) {
        inicializando = false;
        inicializacionPromise = null;
        conexionActivaId += 1;
        connectionPromise = null;
        connectionPromiseId = null;
        ultimoQrDataUrl = null;
        actualizarEstado('connecting', false, { qr: null });
    }
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    if (authStateMongo) await authStateMongo.esperarEscriturasPendientes();
    if (regenerar) {
        const socketAnterior = socket;
        socket = null;
        socketConexionId = null;
        try {
            socketAnterior?.ev?.removeAllListeners?.();
        } catch (error) {
            console.warn('[WhatsApp] No se pudieron retirar listeners antes de regenerar QR:', error.message);
        }
        try {
            socketAnterior?.end?.();
        } catch (error) {
            console.warn('[WhatsApp] No se pudo cerrar el socket antes de regenerar QR:', error.message);
        }
        if (authStateMongo) await authStateMongo.esperarEscriturasPendientes();
        await WhatsappAuth.deleteMany({});
        ultimoQrDataUrl = null;
        actualizarEstado('connecting', false, { qr: null });
    }
    await inicializarWhatsApp();
    return obtenerEstado();
}

async function desvincularWhatsApp() {
    conexionActivaId += 1;
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    inicializando = false;
    inicializacionPromise = null;
    connectionPromise = null;
    connectionPromiseId = null;
    suppressReconnect = true;
    fallosConsecutivos428 = 0;
    limpiezas428SinQr = 0;
    const authState = authStateMongo;
    const socketAnterior = socket;
    socket = null;
    socketConexionId = null;
    try {
        if (socketAnterior?.logout) await socketAnterior.logout();
    } catch (error) {
        console.warn('[WhatsApp] No se pudo cerrar sesión remota; se limpiará la sesión local:', error.message);
    } finally {
        try {
            socketAnterior?.ev?.removeAllListeners?.();
        } catch (error) {
            console.warn('[WhatsApp] No se pudieron retirar listeners al desvincular:', error.message);
        }
        try {
            socketAnterior?.end?.(undefined);
        } catch (error) {
            console.warn('[WhatsApp] No se pudo cerrar el socket al desvincular:', error.message);
        }
    }
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    try {
        await authState?.esperarEscriturasPendientes?.();
        await WhatsappAuth.deleteMany({});
        await WhatsappMensaje.deleteMany({ mediaId: null, mediaTipo: null });
    } catch (error) {
        suppressReconnect = false;
        actualizarEstado('disconnected', false, { qr: null });
        throw error;
    }
    suppressReconnect = false;
    ultimoQrDataUrl = null;
    timestampsConversacionWA.clear();
    actualizarEstado('disconnected', false, { qr: null });
    estadoActual = 'desconectado';
    programarReconexion(1500);
}

async function buscarMensajeWA(mensajeId) {
    const id = String(mensajeId || '').trim();
    if (!id) throw new Error('El identificador del mensaje es obligatorio.');
    let mensaje = await WhatsappMensaje.findOne({ messageId: id }).lean();
    if (!mensaje && mongoose.Types.ObjectId.isValid(id)) {
        mensaje = await WhatsappMensaje.findById(id).lean();
    }
    if (!mensaje) throw new Error('No se encontró el mensaje de WhatsApp.');
    return mensaje;
}

function claveCitadaWA(mensaje) {
    return mensaje.rawKey || {
        remoteJid: mensaje.jid,
        id: mensaje.messageId,
        fromMe: mensaje.direccion === 'saliente',
        participant: ''
    };
}

function datosCitadoWA(mensaje) {
    return {
        messageId: String(mensaje.messageId || ''),
        remitente: mensaje.direccion === 'saliente'
            ? 'Tú'
            : String(mensaje.nombreContacto || mensaje.telefono || ''),
        texto: mensaje.eliminado
            ? String(mensaje.eliminadoTexto || '🚫 Este mensaje fue eliminado')
            : String(mensaje.texto || '')
    };
}

async function descargarMediaPendienteWA(mensajeId) {
    const key = String(mensajeId || '');
    const pendiente = descargasMediaEnCurso.get(key);
    if (pendiente) return pendiente;
    const tarea = (async () => {
        const mensaje = await buscarMensajeWA(key);
        if (mensaje.mediaId) return mensajeConContactoWhatsApp(mensaje);
        if (!mensaje.rawMediaMessage || !mensaje.rawKey) {
            throw new Error('Este mensaje no tiene datos suficientes para recuperar el archivo.');
        }
        const socketWA = socket;
        if (!socketWA) throw new Error('WhatsApp no está conectado para recuperar el archivo.');
        const { downloadMediaMessage } = await cargarBaileys();
        const media = await guardarMediaEntranteWhatsApp({
            key: mensaje.rawKey,
            message: mensaje.rawMediaMessage
        }, downloadMediaMessage, socketWA);
        if (!media) throw new Error('No se pudo recuperar el archivo multimedia.');
        const actualizado = await WhatsappMensaje.findByIdAndUpdate(
            mensaje._id,
            { $set: media },
            { new: true }
        ).lean();
        await emitirMensajeActualizadoWA(actualizado);
        return mensajeConContactoWhatsApp(actualizado);
    })();
    descargasMediaEnCurso.set(key, tarea);
    try {
        return await tarea;
    } finally {
        if (descargasMediaEnCurso.get(key) === tarea) descargasMediaEnCurso.delete(key);
    }
}

async function enviarMensaje({
    telefono,
    texto,
    nombreContacto = '',
    polizaId = null,
    citadoMessageId = null
}) {
    if (!estado.connected || !socket) throw new Error('WhatsApp no está conectado.');
    const numero = normalizarTelefono(telefono);
    const mensaje = String(texto || '').trim();
    if (!mensaje) throw new Error('El mensaje no puede estar vacío.');
    if (mensaje.length > 4000) throw new Error('El mensaje no puede superar 4000 caracteres.');
    let jid = jidParaTelefono(numero);
    if (!numero.startsWith('lid_') && typeof socket.onWhatsApp === 'function') {
        const [destinatario] = await socket.onWhatsApp(jid);
        if (!destinatario?.exists) throw new Error('El número no está registrado en WhatsApp.');
        jid = destinatario.jid || jid;
    }
    const citadoDoc = citadoMessageId ? await buscarMensajeWA(citadoMessageId) : null;
    const quotedOptions = citadoDoc
        ? { quoted: { key: claveCitadaWA(citadoDoc), message: { conversation: citadoDoc.texto } } }
        : undefined;
    const resultado = await socket.sendMessage(
        jid,
        { text: mensaje },
        quotedOptions
    );
    const messageId = String(resultado?.key?.id || '');
    registrarIdEnviadoDesdeApp(messageId);
    const guardado = await WhatsappMensaje.create({
        telefono: numero,
        jid,
        nombreContacto: String(nombreContacto || '').trim(),
        direccion: 'saliente',
        texto: mensaje,
        messageId,
        estadoEnvio: 'enviado',
        leido: true,
        origen: 'app',
        rawKey: resultado?.key ? extraerRawKeyWA(resultado.key) : {
            remoteJid: jid,
            id: messageId,
            fromMe: true,
            participant: ''
        },
        citado: citadoDoc ? datosCitadoWA(citadoDoc) : null,
        fecha: new Date(),
        polizaId: polizaId && mongoose.Types.ObjectId.isValid(polizaId) ? polizaId : null
    });
    const data = guardado.toObject();
    await limitarMensajesWhatsApp(numero);
    emitirSocketWA('whatsapp:mensaje', mensajeConContactoWhatsApp(data));
    return data;
}

async function enviarArchivo({
    telefono,
    buffer,
    mimetype,
    fileName,
    caption = '',
    nombreContacto = '',
    citadoMessageId = null
}) {
    if (!estado.connected || !socket) throw new Error('WhatsApp no está conectado.');
    if (!Buffer.isBuffer(buffer)) throw new Error('El archivo adjunto no es válido.');
    if (buffer.length > MAX_MEDIA_BYTES) throw new Error('El archivo no puede superar 10 MB.');
    const mime = String(mimetype || '').toLowerCase();
    const esImagen = mime.startsWith('image/');
    const esPdf = mime === 'application/pdf';
    if (!esImagen && !esPdf) throw new Error('Solo se permiten imágenes o documentos PDF.');

    const numero = normalizarTelefono(telefono);
    const nombreArchivo = String(fileName || 'archivo')
        .split(/[\\/]/)
        .pop()
        .replace(/[\u0000-\u001f]/g, '')
        .slice(0, 200) || 'archivo';
    const textoCaption = String(caption || '').trim().slice(0, 4000);
    const marcador = `📎 ${nombreArchivo}`;
    const socketActual = socket;
    let jid = jidParaTelefono(numero);
    if (!numero.startsWith('lid_') && typeof socketActual.onWhatsApp === 'function') {
        const [destinatario] = await socketActual.onWhatsApp(jid);
        if (!destinatario?.exists) throw new Error('El número no está registrado en WhatsApp.');
        jid = destinatario.jid || jid;
    }

    const contenido = esImagen
        ? { image: buffer, caption: textoCaption }
        : { document: buffer, mimetype: mime, fileName: nombreArchivo, caption: textoCaption };
    const citadoDoc = citadoMessageId ? await buscarMensajeWA(citadoMessageId) : null;
    const quotedOptions = citadoDoc
        ? { quoted: { key: claveCitadaWA(citadoDoc), message: { conversation: citadoDoc.texto } } }
        : undefined;
    const resultado = await socketActual.sendMessage(jid, contenido, quotedOptions);
    const messageId = String(resultado?.key?.id || `local_${new mongoose.Types.ObjectId()}`);
    registrarIdEnviadoDesdeApp(resultado?.key?.id);
    const mediaGuardado = await WhatsappMedia.create({
        fileName: nombreArchivo,
        mimetype: mime,
        size: buffer.length,
        data: buffer
    });
    const guardado = await guardarMensajeWhatsApp({
        telefono: numero,
        jid,
        nombreContacto: String(nombreContacto || '').trim(),
        direccion: 'saliente',
        texto: textoCaption ? `${marcador}\n${textoCaption}` : marcador,
        messageId,
        estadoEnvio: 'enviado',
        leido: true,
        origen: 'app',
        rawKey: resultado?.key ? extraerRawKeyWA(resultado.key) : {
            remoteJid: jid,
            id: messageId,
            fromMe: true,
            participant: ''
        },
        citado: citadoDoc ? datosCitadoWA(citadoDoc) : null,
        polizaId: null,
        mediaId: mediaGuardado._id,
        mediaTipo: esImagen ? 'imagen' : 'documento',
        mediaNombre: nombreArchivo,
        mimetype: mime,
        fecha: new Date()
    });
    const data = guardado.toObject ? guardado.toObject() : guardado;
    await limitarMensajesWhatsApp(numero);
    emitirSocketWA('whatsapp:mensaje', mensajeConContactoWhatsApp(data));
    return data;
}

async function reaccionarMensajeWA({ mensajeId, emoji }) {
    if (!estado.connected || !socket) throw new Error('WhatsApp no está conectado.');
    const mensaje = await buscarMensajeWA(mensajeId);
    if (!mensaje.rawKey) throw new Error('El mensaje no tiene una clave de WhatsApp para reaccionar.');
    const reaccion = String(emoji || '').trim();
    if (reaccion.length > 16) throw new Error('La reacción no es válida.');
    const jid = mensaje.jid || mensaje.rawKey.remoteJid;
    if (!jid) throw new Error('No se pudo determinar la conversación del mensaje.');
    await socket.sendMessage(jid, { react: { text: reaccion, key: mensaje.rawKey } });
    await WhatsappMensaje.updateOne(
        { _id: mensaje._id },
        { $pull: { reacciones: { de: 'me' } } }
    );
    if (reaccion) {
        await WhatsappMensaje.updateOne(
            { _id: mensaje._id },
            { $push: { reacciones: { emoji: reaccion, de: 'me' } } }
        );
    }
    const actualizado = await WhatsappMensaje.findById(mensaje._id).lean();
    await emitirMensajeActualizadoWA(actualizado);
    return mensajeConContactoWhatsApp(actualizado);
}

async function eliminarMensajeWA({ mensajeId, paraTodos = false }) {
    const mensaje = await buscarMensajeWA(mensajeId);
    if (paraTodos && mensaje.direccion === 'saliente' && mensaje.rawKey) {
        if (!estado.connected || !socket) throw new Error('WhatsApp no está conectado.');
        const jid = mensaje.jid || mensaje.rawKey.remoteJid;
        if (!jid) throw new Error('No se pudo determinar la conversación del mensaje.');
        await socket.sendMessage(jid, { delete: mensaje.rawKey });
    }
    const actualizado = await WhatsappMensaje.findByIdAndUpdate(
        mensaje._id,
        {
            $set: {
                eliminado: true,
                eliminadoTexto: mensaje.direccion === 'saliente'
                    ? '🚫 Eliminaste este mensaje'
                    : '🚫 Este mensaje fue eliminado'
            }
        },
        { new: true }
    ).lean();
    await emitirMensajeActualizadoWA(actualizado);
    return mensajeConContactoWhatsApp(actualizado);
}

async function reenviarMensajeWA({ mensajeId, telefono }) {
    if (!estado.connected || !socket) throw new Error('WhatsApp no está conectado.');
    let original = await buscarMensajeWA(mensajeId);
    if (original.mediaTipo && !original.mediaId) {
        original = await descargarMediaPendienteWA(original._id);
    }
    const numero = normalizarTelefono(telefono);
    const jid = jidParaTelefono(numero);
    let jidDestino = jid;
    if (!numero.startsWith('lid_') && typeof socket.onWhatsApp === 'function') {
        const [destinatario] = await socket.onWhatsApp(jid);
        if (!destinatario?.exists) throw new Error('El número no está registrado en WhatsApp.');
        jidDestino = destinatario.jid || jid;
    }

    let contenido;
    let mediaId = null;
    let mediaTipo = null;
    let mediaNombre = '';
    let mimetype = '';
    if (original.mediaTipo && original.mediaId) {
        const media = await WhatsappMedia.findById(original.mediaId).select('data mimetype fileName').lean();
        if (!media?.data) throw new Error('No se encontró el archivo adjunto para reenviar.');
        const bin = Buffer.isBuffer(media.data)
            ? media.data
            : ArrayBuffer.isView(media.data)
                ? Buffer.from(media.data.buffer, media.data.byteOffset, media.data.byteLength)
                : Buffer.from(media.data.buffer || media.data);
        if (!bin.length) throw new Error('El archivo adjunto está vacío.');
        if (bin.length > MAX_MEDIA_BYTES) throw new Error('El archivo no puede superar 10 MB.');
        mediaTipo = original.mediaTipo;
        mediaNombre = original.mediaNombre || media.fileName || 'archivo';
        mimetype = original.mimetype || media.mimetype || 'application/octet-stream';
        const caption = /^\[(?:Imagen recibida|Audio recibido|Video recibido|Documento recibido|Sticker)\]$/.test(original.texto || '')
            ? ''
            : String(original.texto || '').trim();
        if (mediaTipo === 'imagen') contenido = { image: bin, caption };
        else if (mediaTipo === 'audio') {
            contenido = { audio: bin, mimetype, ptt: /ogg|opus/i.test(mimetype) };
        } else if (mediaTipo === 'video') contenido = { video: bin, caption, mimetype };
        else if (mediaTipo === 'sticker') contenido = { sticker: bin };
        else contenido = { document: bin, mimetype, fileName: mediaNombre, caption };
        mediaId = original.mediaId;
    } else {
        contenido = { text: String(original.texto || '') };
    }

    const resultado = await socket.sendMessage(jidDestino, contenido);
    const messageIdNuevo = String(resultado?.key?.id || `local_${new mongoose.Types.ObjectId()}`);
    const guardado = await WhatsappMensaje.create({
        telefono: numero,
        jid: jidDestino,
        nombreContacto: '',
        direccion: 'saliente',
        origen: 'app',
        texto: original.texto,
        messageId: messageIdNuevo,
        rawKey: resultado?.key ? extraerRawKeyWA(resultado.key) : {
            remoteJid: jidDestino,
            id: messageIdNuevo,
            fromMe: true,
            participant: ''
        },
        estadoEnvio: 'enviado',
        leido: true,
        fecha: new Date(),
        mediaId,
        mediaTipo,
        mediaNombre,
        mimetype
    });
    await limitarMensajesWhatsApp(numero);
    const data = guardado.toObject();
    emitirSocketWA('whatsapp:mensaje', mensajeConContactoWhatsApp(data));
    return mensajeConContactoWhatsApp(data);
}

async function enviarLoteRecordatorios(listaDestinatarios) {
    if (!estado.connected || !socket) throw new Error('WhatsApp no está conectado.');
    if (loteActivo) throw new Error('Ya hay un lote de recordatorios en proceso.');
    if (!Array.isArray(listaDestinatarios) || listaDestinatarios.length === 0) {
        throw new Error('La lista de destinatarios está vacía.');
    }
    loteActivo = true;
    const resultados = [];
    try {
        for (let index = 0; index < listaDestinatarios.length; index += 1) {
            const destinatario = listaDestinatarios[index];
            try {
                const mensaje = await enviarMensaje(destinatario);
                resultados.push({ success: true, telefono: mensaje.telefono, mensajeId: mensaje._id });
            } catch (error) {
                resultados.push({ success: false, telefono: String(destinatario?.telefono || ''), error: error.message });
            }
            emitirSocketWA('whatsapp:lote-progreso', {
                actual: index + 1,
                total: listaDestinatarios.length,
                resultado: resultados[resultados.length - 1]
            });
            if (index < listaDestinatarios.length - 1) {
                await new Promise(resolve => setTimeout(resolve, 4000 + Math.floor(Math.random() * 4001)));
            }
        }
    } finally {
        loteActivo = false;
    }
    return resultados;
}

function obtenerEstado() {
    return {
        status: estado.status,
        connected: estado.connected,
        qr: ultimoQrDataUrl,
        estado: estadoActual,
        conectado: estado.connected
    };
}

module.exports = {
    inicializarWhatsApp,
    reconectarWhatsApp,
    desvincularWhatsApp,
    enviarMensaje,
    enviarArchivo,
    reenviarMensajeWA,
    reaccionarMensajeWA,
    eliminarMensajeWA,
    descargarMediaPendienteWA,
    enviarLoteRecordatorios,
    normalizarTelefono,
    solicitarHistorialPrevioChat,
    obtenerEstado,
    obtenerFotoPerfil
};
