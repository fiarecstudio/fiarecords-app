const mongoose = require('mongoose');
const pino = require('pino');
const qrcode = require('qrcode');
const WhatsappAuth = require('../models/WhatsappAuth');
const WhatsappMensaje = require('../models/WhatsappMensaje');

let io = null;
let socket = null;
let baileysApi = null;
let estado = { status: 'disconnected', connected: false, qr: null };
let connectionPromise = null;
let reconnectTimer = null;
let suppressReconnect = false;
let loteActivo = false;

function emitir(evento, data) {
    if (io) io.of('/chat').emit(evento, data);
}

function actualizarEstado(status, connected = false, extra = {}) {
    estado = { ...estado, status, connected, ...extra };
    emitir('whatsapp:status', {
        status: estado.status,
        connected: estado.connected,
        qrAvailable: Boolean(estado.qr)
    });
}

function normalizarTelefono(value) {
    const digits = String(value || '').replace(/\D/g, '');
    if (/^521\d{10}$/.test(digits)) return digits.slice(3);
    if (/^52\d{10}$/.test(digits)) return digits.slice(2);
    if (/^\d{10}$/.test(digits)) return digits;
    throw new Error('El teléfono debe ser mexicano y tener 10 dígitos.');
}

function jidATelefono(jid) {
    if (typeof jid !== 'string' || !jid.endsWith('@s.whatsapp.net')) return null;
    try {
        return normalizarTelefono(jid.split('@')[0]);
    } catch (error) {
        return null;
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

async function cargarEstadoAutenticacion(BufferJSON, initAuthCreds, proto) {
    const docCreds = await WhatsappAuth.findById('creds').lean();
    const creds = docCreds ? JSON.parse(docCreds.data, BufferJSON.reviver) : initAuthCreds();
    const keys = {
        async get(type, ids) {
            const idsMongo = ids.map(id => `key:${type}:${id}`);
            const docs = await WhatsappAuth.find({ _id: { $in: idsMongo } }).lean();
            const byId = new Map(docs.map(doc => [doc._id, doc.data]));
            return ids.reduce((result, id) => {
                const data = byId.get(`key:${type}:${id}`);
                if (data !== undefined) {
                    const value = JSON.parse(data, BufferJSON.reviver);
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
                        writes.push(WhatsappAuth.deleteOne({ _id }));
                    } else {
                        writes.push(WhatsappAuth.updateOne(
                            { _id },
                            { $set: { data: JSON.stringify(value, BufferJSON.replacer) } },
                            { upsert: true }
                        ));
                    }
                }
            }
            await Promise.all(writes);
        }
    };
    return {
        state: { creds, keys },
        saveCreds: () => WhatsappAuth.updateOne(
            { _id: 'creds' },
            { $set: { data: JSON.stringify(creds, BufferJSON.replacer) } },
            { upsert: true }
        )
    };
}

function programarReconectar(delayMs = 3000) {
    if (suppressReconnect || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        conectarSocket().catch(error => {
            console.error('[WhatsApp] No se pudo reconectar:', error.message);
            actualizarEstado('disconnected', false, { qr: null });
            programarReconectar(Math.min(delayMs * 2, 30000));
        });
    }, delayMs);
}

function obtenerTexto(message) {
    const payload = message.message || {};
    return payload.conversation
        || payload.extendedTextMessage?.text
        || payload.imageMessage?.caption
        || payload.videoMessage?.caption
        || payload.documentMessage?.caption
        || '';
}

async function conectarSocket() {
    if (socket && ['connecting', 'qr', 'connected'].includes(estado.status)) return socket;
    if (connectionPromise) return connectionPromise;

    connectionPromise = (async () => {
        const { makeWASocket, BufferJSON, initAuthCreds, DisconnectReason, proto } = await cargarBaileys();
        const { state, saveCreds } = await cargarEstadoAutenticacion(BufferJSON, initAuthCreds, proto);
        const nuevoSocket = makeWASocket({
            auth: state,
            syncFullHistory: false,
            markOnlineOnConnect: false,
            printQRInTerminal: false,
            logger: pino({ level: 'silent' })
        });
        socket = nuevoSocket;
        actualizarEstado('connecting', false, { qr: null });
        nuevoSocket.ev.on('creds.update', saveCreds);
        nuevoSocket.ev.on('connection.update', async update => {
            if (socket !== nuevoSocket) return;
            if (update.qr) {
                try {
                    const qr = await qrcode.toDataURL(update.qr);
                    if (socket !== nuevoSocket) return;
                    actualizarEstado('qr', false, { qr });
                    emitir('whatsapp:qr', { qr });
                } catch (error) {
                    console.error('[WhatsApp] No se pudo generar el QR:', error.message);
                }
            }
            if (update.connection === 'open') {
                if (reconnectTimer) clearTimeout(reconnectTimer);
                reconnectTimer = null;
                actualizarEstado('connected', true, { qr: null });
                console.log('[WhatsApp] Conectado.');
            } else if (update.connection === 'close') {
                socket = null;
                const statusCode = update.lastDisconnect?.error?.output?.statusCode;
                const loggedOut = statusCode === DisconnectReason.loggedOut;
                actualizarEstado(loggedOut ? 'qr' : 'disconnected', false, { qr: null });
                if (loggedOut) {
                    try {
                        await WhatsappAuth.deleteMany({});
                    } catch (error) {
                        console.error('[WhatsApp] No se pudieron limpiar las credenciales cerradas:', error.message);
                    }
                }
                programarReconectar(loggedOut ? 1000 : 4000);
            }
        });
        nuevoSocket.ev.on('messages.upsert', async ({ messages, type }) => {
            if (type !== 'notify') return;
            for (const message of messages || []) {
                const key = message.key || {};
                const jid = key.remoteJid || '';
                if (key.fromMe || jid === 'status@broadcast' || jid.endsWith('@g.us')) continue;
                const telefono = jidATelefono(jid);
                const texto = obtenerTexto(message);
                if (!telefono || !texto.trim()) continue;
                try {
                    const guardado = await WhatsappMensaje.create({
                        telefono,
                        jid,
                        nombreContacto: message.pushName || '',
                        direccion: 'entrante',
                        texto: texto.trim(),
                        messageId: key.id || '',
                        estadoEnvio: 'recibido',
                        leido: false
                    });
                    emitir('whatsapp:mensaje', guardado.toObject());
                } catch (error) {
                    console.error('[WhatsApp] No se pudo guardar mensaje entrante:', error.message);
                }
            }
        });
        return nuevoSocket;
    })();

    try {
        return await connectionPromise;
    } finally {
        connectionPromise = null;
    }
}

async function inicializarWhatsApp(socketIo) {
    io = socketIo;
    await conectarSocket();
    return obtenerEstado();
}

async function reconectarWhatsApp(regenerar = false) {
    if (estado.connected) return obtenerEstado();
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    if (regenerar) {
        const socketAnterior = socket;
        socket = null;
        socketAnterior?.ev?.removeAllListeners?.();
        socketAnterior?.end?.();
        await WhatsappAuth.deleteMany({});
        actualizarEstado('connecting', false, { qr: null });
    }
    await conectarSocket();
    return obtenerEstado();
}

async function desvincularWhatsApp() {
    suppressReconnect = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    const socketAnterior = socket;
    socket = null;
    try {
        if (socketAnterior?.logout) await socketAnterior.logout();
    } catch (error) {
        console.warn('[WhatsApp] No se pudo cerrar sesión remota; se limpiará la sesión local:', error.message);
    }
    try {
        await WhatsappAuth.deleteMany({});
    } catch (error) {
        suppressReconnect = false;
        actualizarEstado('disconnected', false, { qr: null });
        throw error;
    }
    suppressReconnect = false;
    actualizarEstado('connecting', false, { qr: null });
    programarReconectar(1000);
}

async function enviarMensaje({ telefono, texto, nombreContacto = '', polizaId = null }) {
    if (!estado.connected || !socket) throw new Error('WhatsApp no está conectado.');
    const numero = normalizarTelefono(telefono);
    const mensaje = String(texto || '').trim();
    if (!mensaje) throw new Error('El mensaje no puede estar vacío.');
    if (mensaje.length > 4000) throw new Error('El mensaje no puede superar 4000 caracteres.');
    let jid = `521${numero}@s.whatsapp.net`;
    if (typeof socket.onWhatsApp === 'function') {
        const [destinatario] = await socket.onWhatsApp(jid);
        if (!destinatario?.exists) throw new Error('El número no está registrado en WhatsApp.');
        jid = destinatario.jid || jid;
    }
    const resultado = await socket.sendMessage(jid, { text: mensaje });
    const guardado = await WhatsappMensaje.create({
        telefono: numero,
        jid,
        nombreContacto: String(nombreContacto || '').trim(),
        direccion: 'saliente',
        texto: mensaje,
        messageId: resultado?.key?.id || '',
        estadoEnvio: 'enviado',
        leido: true,
        polizaId: polizaId && mongoose.Types.ObjectId.isValid(polizaId) ? polizaId : null
    });
    const data = guardado.toObject();
    emitir('whatsapp:mensaje', data);
    return data;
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
            emitir('whatsapp:lote-progreso', {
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
    return { status: estado.status, connected: estado.connected, qr: estado.qr };
}

module.exports = {
    inicializarWhatsApp,
    reconectarWhatsApp,
    desvincularWhatsApp,
    enviarMensaje,
    enviarLoteRecordatorios,
    normalizarTelefono,
    obtenerEstado
};
