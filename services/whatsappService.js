const mongoose = require('mongoose');
const pino = require('pino');
const qrcode = require('qrcode');
const WhatsappAuth = require('../models/WhatsappAuth');
const WhatsappMensaje = require('../models/WhatsappMensaje');

let ioRef = null;
let socket = null;
let conexionActivaId = 0;
let conexionPromiseId = null;
let socketConexionId = null;
let baileysApi = null;
let authStateMongo = null;
let estado = { status: 'disconnected', connected: false, qr: null };
let connectionPromise = null;
let reconnectTimer = null;
let suppressReconnect = false;
let loteActivo = false;
const nombresContactosWhatsApp = new Map();
const mensajesEnCurso = new Map();

function emitirSocketWA(evento, payload) {
    if (!ioRef) return;
    ioRef.emit(evento, payload);
    ioRef.of('/chat').emit(evento, payload);
}

function actualizarEstado(status, connected = false, extra = {}) {
    estado = { ...estado, status, connected, ...extra };
    emitirSocketWA('whatsapp:status', {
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

async function resolverTelefonoMensaje(message, socketWA) {
    const key = message.key || {};
    const remoteJid = String(key.remoteJid || '');
    if (remoteJid === 'status@broadcast' || remoteJid.endsWith('@g.us')) return null;

    if (remoteJid.endsWith('@lid')) {
        for (const alternateJid of [key.remoteJidAlt, key.participantAlt]) {
            const telefono = jidATelefono(alternateJid);
            if (telefono) return { telefono, jid: alternateJid };
        }

        try {
            const mappedJid = await socketWA.signalRepository?.lidMapping?.getPNForLID?.(remoteJid);
            const telefono = jidATelefono(mappedJid);
            if (telefono) return { telefono, jid: mappedJid };
        } catch (error) {
            console.warn('[WhatsApp] No se pudo resolver el teléfono para el LID:', error.message);
        }
        return null;
    }

    const telefono = jidATelefono(remoteJid);
    return telefono ? { telefono, jid: remoteJid } : null;
}

function fechaMensajeWhatsApp(message) {
    const timestamp = message.messageTimestamp;
    if (timestamp instanceof Date) return timestamp;
    const segundos = typeof timestamp?.toNumber === 'function' ? timestamp.toNumber() : Number(timestamp);
    return Number.isFinite(segundos) && segundos > 0
        ? new Date(segundos * 1000)
        : new Date();
}

async function prepararMensajeWhatsApp(message, socketWA) {
    const key = message.key || {};
    const contacto = await resolverTelefonoMensaje(message, socketWA);
    const texto = obtenerTexto(message).trim();
    const messageId = String(key.id || '');
    if (!contacto || !texto || !messageId) return null;

    const fromMe = key.fromMe === true;
    return {
        telefono: contacto.telefono,
        jid: contacto.jid,
        nombreContacto: String(
            message.pushName || nombresContactosWhatsApp.get(contacto.telefono) || ''
        ).trim(),
        direccion: fromMe ? 'saliente' : 'entrante',
        texto,
        messageId,
        estadoEnvio: fromMe ? 'enviado' : 'recibido',
        leido: fromMe,
        createdAt: fechaMensajeWhatsApp(message)
    };
}

async function guardarMensajeWhatsApp(registro) {
    const pendiente = mensajesEnCurso.get(registro.messageId);
    if (pendiente) return pendiente;

    const escritura = WhatsappMensaje.findOneAndUpdate(
        { messageId: registro.messageId },
        { $setOnInsert: registro },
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
        .sort({ createdAt: -1, _id: -1 })
        .skip(15)
        .select('_id')
        .lean();
    if (antiguos.length) {
        await WhatsappMensaje.deleteMany({ _id: { $in: antiguos.map(mensaje => mensaje._id) } });
    }
}

async function actualizarContactosWhatsApp(contacts, socketWA, miConexionId) {
    for (const contact of contacts || []) {
        if (miConexionId !== conexionActivaId || socket !== socketWA) return;

        const candidates = [contact.id, contact.jid, contact.phoneNumber, contact.pn];
        let telefono = candidates.map(telefonoContacto).find(Boolean);
        if (!telefono) {
            const lidJid = candidates.find(jid => typeof jid === 'string' && jid.endsWith('@lid'));
            if (lidJid) {
                try {
                    telefono = jidATelefono(
                        await socketWA.signalRepository?.lidMapping?.getPNForLID?.(lidJid)
                    );
                } catch (error) {
                    console.warn('[WhatsApp] No se pudo resolver el teléfono del contacto LID:', error.message);
                }
            }
        }
        const nombre = String(
            contact.name || contact.notify || contact.verifiedName || contact.shortName || ''
        ).trim();
        if (miConexionId !== conexionActivaId || socket !== socketWA) return;
        if (!telefono || !nombre) continue;

        nombresContactosWhatsApp.set(telefono, nombre);
        await WhatsappMensaje.updateMany({ telefono }, { $set: { nombreContacto: nombre } });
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

function obtenerTexto(message) {
    const payload = message.message || {};
    const texto = payload.conversation
        || payload.extendedTextMessage?.text
        || payload.imageMessage?.caption
        || payload.audioMessage?.caption
        || payload.videoMessage?.caption
        || payload.documentMessage?.caption
        || '';
    if (String(texto).trim()) return String(texto).trim();
    if (payload.imageMessage) return '[Imagen recibida]';
    if (payload.audioMessage) return '[Audio recibido]';
    if (payload.documentMessage) return '[Documento recibido]';
    if (payload.videoMessage) return '[Video recibido]';
    return '';
}

async function conectarSocket(miConexionId) {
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
            fetchLatestWaWebVersion,
            fetchLatestBaileysVersion,
            makeCacheableSignalKeyStore
        } = await cargarBaileys();
        if (miConexionId !== conexionActivaId) return null;
        let versionResult;
        try {
            versionResult = await fetchLatestWaWebVersion();
            if (versionResult?.error) throw versionResult.error;
        } catch (error) {
            console.warn('[WhatsApp] No se pudo obtener la versión web; usando la versión de Baileys:', error.message || error);
            versionResult = await fetchLatestBaileysVersion();
        }
        if (miConexionId !== conexionActivaId) return null;
        const version = versionResult?.version;
        if (!Array.isArray(version)) {
            throw new Error('No se pudo determinar una versión compatible de WhatsApp Web.');
        }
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
            version,
            browser: Browsers.macOS('Desktop'),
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
                actualizarEstado('connected', true, { qr: null });
                console.log('[WhatsApp] Conectado.');
            } else if (update.connection === 'close') {
                socket = null;
                socketConexionId = null;
                const lastDisconnect = update.lastDisconnect;
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                console.log('[WhatsApp] Conexión cerrada. Código:', statusCode, lastDisconnect?.error?.message || '');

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

                const loggedOut = statusCode === DisconnectReason.loggedOut;
                const registered = state.creds.registered === true;
                const qrRefsExpired = state.creds.registered !== true
                    && /QR refs attempts ended/i.test(lastDisconnect?.error?.message || '');
                actualizarEstado(loggedOut ? 'qr' : 'disconnected', false, { qr: null });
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
                if (loggedOut) {
                    try {
                        await authState.esperarEscriturasPendientes();
                        if (miConexionId !== conexionActivaId || socket !== null) return;
                        await WhatsappAuth.deleteMany({});
                    } catch (error) {
                        console.error('[WhatsApp] No se pudieron limpiar las credenciales cerradas:', error.message);
                    }
                }
                programarReconexion(loggedOut ? (registered ? 1000 : 3000) : 4000);
            }
        });
        nuevoSocket.ev.on('messages.upsert', async ({ messages, type }) => {
            if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
            if (type !== 'notify') return;
            const telefonos = new Set();
            for (const message of messages || []) {
                if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
                if (message.key?.fromMe) continue;
                try {
                    const registro = await prepararMensajeWhatsApp(message, nuevoSocket);
                    if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
                    if (!registro) continue;
                    const guardado = await guardarMensajeWhatsApp(registro);
                    if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
                    telefonos.add(guardado.telefono);
                    emitirSocketWA('whatsapp:mensaje', guardado);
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
        nuevoSocket.ev.on('contacts.upsert', async contacts => {
            if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
            try {
                await actualizarContactosWhatsApp(contacts, nuevoSocket, miConexionId);
            } catch (error) {
                console.error('[WhatsApp] No se pudieron actualizar los contactos:', error.message);
            }
        });
        nuevoSocket.ev.on('messaging-history.set', async ({ messages = [], contacts = [] } = {}) => {
            if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
            try {
                await actualizarContactosWhatsApp(contacts, nuevoSocket, miConexionId);
                const porTelefono = new Map();
                for (const message of messages) {
                    if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
                    const registro = await prepararMensajeWhatsApp(message, nuevoSocket);
                    if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
                    if (!registro) continue;
                    if (!porTelefono.has(registro.telefono)) porTelefono.set(registro.telefono, []);
                    porTelefono.get(registro.telefono).push(registro);
                }
                for (const [telefono, registros] of porTelefono) {
                    registros.sort((a, b) => a.createdAt - b.createdAt);
                    for (const registro of registros.slice(-15)) {
                        if (miConexionId !== conexionActivaId || socket !== nuevoSocket) return;
                        const guardado = await guardarMensajeWhatsApp(registro);
                        emitirSocketWA('whatsapp:mensaje', guardado);
                    }
                    await limitarMensajesWhatsApp(telefono);
                }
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
    const miConexionId = ++conexionActivaId;
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    if (socketIo) ioRef = socketIo;
    if (socket) {
        try {
            socket.ev.removeAllListeners();
            socket.end(undefined);
        } catch (_) {}
        socket = null;
        socketConexionId = null;
    }
    if (authStateMongo) await authStateMongo.esperarEscriturasPendientes();
    await conectarSocket(miConexionId);
    return obtenerEstado();
}

async function reconectarWhatsApp(regenerar = false) {
    if (estado.connected) return obtenerEstado();
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    if (authStateMongo) await authStateMongo.esperarEscriturasPendientes();
    if (regenerar) {
        const socketAnterior = socket;
        socket = null;
        socketConexionId = null;
        socketAnterior?.ev?.removeAllListeners?.();
        socketAnterior?.end?.();
        if (authStateMongo) await authStateMongo.esperarEscriturasPendientes();
        await WhatsappAuth.deleteMany({});
        actualizarEstado('connecting', false, { qr: null });
    }
    await inicializarWhatsApp();
    return obtenerEstado();
}

async function desvincularWhatsApp() {
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    suppressReconnect = true;
    const socketAnterior = socket;
    socket = null;
    socketConexionId = null;
    try {
        if (socketAnterior?.logout) await socketAnterior.logout();
    } catch (error) {
        console.warn('[WhatsApp] No se pudo cerrar sesión remota; se limpiará la sesión local:', error.message);
    }
    try {
        if (authStateMongo) await authStateMongo.esperarEscriturasPendientes();
        await WhatsappAuth.deleteMany({});
    } catch (error) {
        suppressReconnect = false;
        actualizarEstado('disconnected', false, { qr: null });
        throw error;
    }
    suppressReconnect = false;
    actualizarEstado('connecting', false, { qr: null });
    programarReconexion(1000);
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
    await limitarMensajesWhatsApp(numero);
    emitirSocketWA('whatsapp:mensaje', data);
    return data;
}

async function enviarArchivo({ telefono, buffer, mimetype, fileName, caption = '', nombreContacto = '' }) {
    if (!estado.connected || !socket) throw new Error('WhatsApp no está conectado.');
    if (!Buffer.isBuffer(buffer)) throw new Error('El archivo adjunto no es válido.');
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
    let jid = `521${numero}@s.whatsapp.net`;
    if (typeof socketActual.onWhatsApp === 'function') {
        const [destinatario] = await socketActual.onWhatsApp(jid);
        if (!destinatario?.exists) throw new Error('El número no está registrado en WhatsApp.');
        jid = destinatario.jid || jid;
    }

    const contenido = esImagen
        ? { image: buffer, caption: textoCaption }
        : { document: buffer, mimetype: mime, fileName: nombreArchivo, caption: textoCaption };
    const resultado = await socketActual.sendMessage(jid, contenido);
    const guardado = await guardarMensajeWhatsApp({
        telefono: numero,
        jid,
        nombreContacto: String(nombreContacto || '').trim(),
        direccion: 'saliente',
        texto: textoCaption ? `${marcador}\n${textoCaption}` : marcador,
        messageId: String(resultado?.key?.id || `local_${new mongoose.Types.ObjectId()}`),
        estadoEnvio: 'enviado',
        leido: true,
        polizaId: null,
        createdAt: new Date()
    });
    const data = guardado.toObject ? guardado.toObject() : guardado;
    await limitarMensajesWhatsApp(numero);
    emitirSocketWA('whatsapp:mensaje', data);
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
    return { status: estado.status, connected: estado.connected, qr: estado.qr };
}

module.exports = {
    inicializarWhatsApp,
    reconectarWhatsApp,
    desvincularWhatsApp,
    enviarMensaje,
    enviarArchivo,
    enviarLoteRecordatorios,
    normalizarTelefono,
    obtenerEstado
};
