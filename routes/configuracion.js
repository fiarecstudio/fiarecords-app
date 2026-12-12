const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const Configuracion = require('../models/Configuracion');
const Empresa = require('../models/Empresa'); // Importar para buscar empresa principal
const auth = require('../middleware/auth');
const { applyTenantFilter, buildQueryFilter, hasTenantAccess, limpiarEmpresaId, getEmpresaPrincipalId } = require('../middleware/tenantFilter');
const multer = require('multer');
const sanitizeHtml = require('sanitize-html');

// Configuración de Multer
const storage = multer.memoryStorage();
const upload = multer({ 
    storage,
    limits: { fileSize: 2 * 1024 * 1024 } // 2MB
});

// Ruta pública: obtener logo Y FAVICON
// REGLA DE NEGOCIO: Login siempre muestra FIA RECORDS (empresa principal)
// Si hay empresaId, muestra logo de esa empresa (con fallback a FIA si no tiene)
// NUNCA devuelve error 500 ni objeto vacío - siempre hay fallback a FIA RECORDS
router.get('/public/logo', async (req, res) => {
    try {
        // FASE 5: Usar función de utilidad para limpiar el empresaId
        let empresaId = limpiarEmpresaId(req.query.empresaId);
        
        // Si no hay empresaId válido, usar fallback automático a empresa principal
        if (!empresaId) {
            empresaId = await getEmpresaPrincipalId();
        }
        
        let config = null;
        let configPrincipal = null;
        
        // Siempre obtener la configuración principal (FIA RECORDS) como respaldo definitivo
        const empresaPrincipalId = await getEmpresaPrincipalId();
        if (empresaPrincipalId) {
            configPrincipal = await Configuracion.findOne({ 
                empresaId: new mongoose.Types.ObjectId(empresaPrincipalId) 
            });
        }
        
        if (empresaId && empresaId !== empresaPrincipalId) {
            // Si se proporciona empresaId válido diferente de la principal, buscar esa config
            config = await Configuracion.findOne({ 
                empresaId: new mongoose.Types.ObjectId(empresaId) 
            });
            // Si la empresa no tiene logo, usar el de la principal (fallback)
            if (!config || !config.logoBase64) {
                config = configPrincipal;
            }
        } else {
            // Usar empresa principal directamente
            config = configPrincipal;
        }
        
        // ÚLTIMO RESGUARDO: Si aún no hay config, buscar CUALQUIER configuración
        if (!config) {
            config = await Configuracion.findOne({ logoBase64: { $exists: true, $ne: null } });
        }
        
        // Respuesta garantizada: NUNCA 500, NUNCA vacío si hay datos en el sistema
        const respuesta = {
            logoBase64: config && config.logoBase64 ? config.logoBase64 : null,
            faviconBase64: config && config.faviconBase64 ? config.faviconBase64 : null,
            empresaId: empresaId || empresaPrincipalId || null
        };
        
        res.json(respuesta);
    } catch (err) { 
        console.error('[Logo] Error crítico (pero controlado):', err);
        // ÚLTIMO RESGUARDO: Devolver nulls pero con status 200 para no romper el frontend
        res.status(200).json({ 
            logoBase64: null, 
            faviconBase64: null,
            empresaId: null,
            _error: true,
            _message: 'Error interno, pero la petición no se rompe'
        }); 
    }
});

// --- REQUIERE LOGIN ---
router.use(auth);

router.use((req, res, next) => {
    const headerEmpresaId = req.headers['x-empresa-id'];
    const usuario = req.user;
    const superAdmin = Boolean(usuario?.isSuperAdmin || usuario?.role === 'superadmin');
    if (
        headerEmpresaId &&
        !superAdmin &&
        (!usuario?.empresaId || headerEmpresaId.toString() !== usuario.empresaId.toString())
    ) {
        return res.status(403).json({ error: 'No autorizado para acceder a la configuración de otra empresa.' });
    }
    return next();
});

const isAdmin = (req, res, next) => {
    if (req.user && (req.user.role === 'admin' || req.user.role === 'superadmin' || req.user.isSuperAdmin)) next();
    else return res.status(403).json({ error: 'Acceso denegado.' });
};

// FASE 3: Helper para obtener/crear config de la empresa del usuario
const getOrCreateConfig = async (empresaId) => {
    try {
        // Validar que sea un ObjectId válido
        if (!mongoose.Types.ObjectId.isValid(empresaId)) {
            console.error('[Config] empresaId inválido:', empresaId);
            throw new Error('empresaId inválido');
        }
        
        let config = await Configuracion.findOneAndUpdate(
            { empresaId: new mongoose.Types.ObjectId(empresaId) },
            { $setOnInsert: { empresaId: new mongoose.Types.ObjectId(empresaId) } },
            { new: true, upsert: true, setDefaultsOnInsert: true }
        );
        
        return config;
    } catch (err) {
        console.error('[Config] Error en getOrCreateConfig:', err);
        throw err;
    }
};

router.get('/', async (req, res) => {
    try {
        // FASE 4: Identidad Automática - Priorizar header o usar empresa del usuario
        const headerId = req.headers['x-empresa-id'] || req.headers['X-Empresa-Id'];

        // 1. Prioridad Máxima: El header del Super Admin (si no es 'all')
        let finalEmpresaId = (headerId && headerId !== 'all') ? headerId : null;

        // 2. Prioridad de Identidad: Si no hay header válido, usar el ID del usuario logueado
        if (!finalEmpresaId && req.user && req.user.empresaId) {
            finalEmpresaId = req.user.empresaId;
        }

        if (!finalEmpresaId) {
            console.error('[Config] No se pudo determinar la empresa');
            return res.status(400).json({ error: 'No se pudo determinar la empresa' });
        }
        let config = await getOrCreateConfig(finalEmpresaId);

        // FASE 4: Fallback de logo - Si la empresa no tiene logo, usar el de FIA RECORDS
        if (!config || !config.logoBase64) {
            try {
                const empresaPrincipal = await Empresa.findOne({ isDefault: true });
                if (empresaPrincipal) {
                    const configPrincipal = await Configuracion.findOne({ empresaId: empresaPrincipal._id });
                    if (configPrincipal && configPrincipal.logoBase64) {
                        if (!config) {
                            // Si config es null, crear un objeto por defecto con el empresaId
                            config = { empresaId: finalEmpresaId };
                        } else {
                            config = config.toObject(); // Convertir a objeto plano para modificar
                        }
                        config.logoBase64 = configPrincipal.logoBase64;
                        config.faviconBase64 = configPrincipal.faviconBase64;
                    }
                }
            } catch (fallbackError) {
                console.warn('[Config] Error al obtener fallback de logo:', fallbackError);
                // Continuar sin fallback
            }
        }

        // Si config sigue siendo null, devolver un objeto por defecto
        if (!config) {
            console.warn('[Config] No se pudo obtener o crear configuración, devolviendo defaults');
            config = { empresaId: finalEmpresaId };
        }

        // AGREGAR DATOS DE LA EMPRESA (incluyendo moduloSeguros y tipoDashboard)
        try {
            const empresa = await Empresa.findById(finalEmpresaId);
            if (empresa) {
                if (config.toObject) {
                    config = config.toObject();
                }
                
                // ASIGNACIÓN DIRECTA Y EXPLÍCITA
                config.moduloSeguros = empresa.moduloSeguros || false;
                config.tipoDashboard = empresa.tipoDashboard || 'estandar';
                config.nombreEmpresa = empresa.nombre;
                
                // AGREGAR CONFIGURACIÓN SMTP (sin contraseña por seguridad)
                if (empresa.notificaciones && empresa.notificaciones.email) {
                    config.notificacionesEmail = {
                        enabled: empresa.notificaciones.email.enabled,
                        smtpHost: empresa.notificaciones.email.smtpHost,
                        smtpPort: empresa.notificaciones.email.smtpPort,
                        smtpUser: empresa.notificaciones.email.smtpUser,
                        firmaHTML: empresa.notificaciones.email.firmaHTML || empresa.notificaciones.email.signatureHtml || '',
                        signatureHtml: empresa.notificaciones.email.firmaHTML || empresa.notificaciones.email.signatureHtml || ''
                        // smtpPass NO se envía al frontend por seguridad
                    };
                }
                
            } else {
                if (config.toObject) {
                    config = config.toObject();
                }
                config.moduloSeguros = false;
                config.tipoDashboard = 'estandar';
            }
        } catch (empresaError) {
            console.error('[Config] 🔥 ERROR al obtener empresa:', empresaError);
            if (config.toObject) {
                config = config.toObject();
            }
            config.moduloSeguros = false;
            config.tipoDashboard = 'estandar';
        }

        // Logs eliminados para evitar spam en terminal del servidor
        res.json(config);
    } catch (err) {
        console.error('[Config] Error completo:', err);
        console.error('[Config] Stack:', err.stack);
        // En caso de error, devolver configuración por defecto para no romper el frontend
        res.status(500).json({ 
            error: 'Error interno del servidor',
            empresaId: req.user?.empresaId || null,
            logoBase64: null,
            faviconBase64: null,
            firmaBase64: null,
            datosBancarios: {},
            horarioLaboral: {},
            plantillasDoc: {
                encabezado1: "FiaRecords Studio",
                encabezado2: "Juárez N.L.",
                terminosCotizacion: "Este presupuesto tiene una vigencia de 15 días.",
                terminosContrato: "Este contrato es vinculante entre ambas partes."
            },
            moduloSeguros: false
        });
    }
});

// GET /empresa - Obtener nombre de la empresa actual
router.get('/empresa', async (req, res) => {
    try {
        const headerId = req.headers['x-empresa-id'] || req.headers['X-Empresa-Id'];
        let finalEmpresaId = (headerId && headerId !== 'all') ? headerId : null;
        
        if (!finalEmpresaId && req.user && req.user.empresaId) {
            finalEmpresaId = req.user.empresaId;
        }
        
        if (!finalEmpresaId) {
            return res.json({ nombre: 'Fia Records' });
        }
        
        const Empresa = require('../models/Empresa');
        const empresa = await Empresa.findById(finalEmpresaId);
        
        if (empresa) {
            res.json({ nombre: empresa.nombre });
        } else {
            res.json({ nombre: 'Fia Records' });
        }
    } catch (err) {
        console.error('[Config/Empresa] Error:', err);
        res.json({ nombre: 'Fia Records' });
    }
});

router.put('/datos-bancarios', isAdmin, async (req, res) => {
    try {
        const config = await Configuracion.findOneAndUpdate(
            { empresaId: req.user.empresaId },
            { $set: { datosBancarios: req.body.datosBancarios } },
            { new: true, upsert: true }
        );
        res.json(config);
    } catch (err) { res.status(500).json({ error: 'Error guardar banco' }); }
});

router.put('/horarios', isAdmin, async (req, res) => {
    try {
        const config = await Configuracion.findOneAndUpdate(
            { empresaId: req.user.empresaId },
            { $set: { horarioLaboral: req.body.horarioLaboral } },
            { new: true, upsert: true }
        );
        res.json(config);
    } catch (err) { res.status(500).json({ error: 'Error guardar horarios' }); }
});

// ==========================================================
// --- NUEVO: GUARDAR PLANTILLAS DE DOCUMENTOS (CONTRATOS) ---
// ==========================================================
router.put('/plantillas', isAdmin, async (req, res) => {
    try {
        // FASE 5: Prioridad ABSOLUTA: header X-Empresa-Id, fallback a empresa del usuario
        const headerId = req.headers['x-empresa-id'] || req.headers['X-Empresa-Id'];
        const userEmpresaId = req.user && req.user.empresaId ? req.user.empresaId.toString() : null;
        
        // Limpiar y validar: header tiene prioridad, luego el usuario
        let targetId = limpiarEmpresaId(headerId) || userEmpresaId;
        
        if (!targetId) {
            return res.status(400).json({ 
                error: "No se pudo determinar la empresa. Selecciona una empresa específica o verifica tu sesión." 
            });
        }
        
        const config = await Configuracion.findOneAndUpdate(
            { empresaId: new mongoose.Types.ObjectId(targetId) },
            { $set: { plantillasDoc: req.body.plantillasDoc } },
            { new: true, upsert: true }
        );
        res.json(config);
    } catch (err) { res.status(500).json({ error: 'Error al guardar plantillas' }); }
});
// ==========================================================

router.post('/upload-firma', [isAdmin, upload.single('firmaFile')], async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No archivo' });
    try {
        const b64 = Buffer.from(req.file.buffer).toString('base64');
        const dataURI = `data:${req.file.mimetype};base64,${b64}`;
        const config = await Configuracion.findOneAndUpdate(
            { empresaId: req.user.empresaId }, 
            { $set: { firmaBase64: dataURI } },
            { new: true, upsert: true }
        );
        res.json({ message: 'Firma guardada', firmaBase64: config.firmaBase64 });
    } catch (err) { res.status(500).json({ error: 'Error subida' }); }
});

router.post('/upload-logo', [isAdmin, upload.single('logoFile')], async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ error: 'No archivo' });
        }
        
        // 🔥 FUERZA BRUTA: Eliminar índice fantasma singletonId_1
        try {
            await Configuracion.collection.dropIndex('singletonId_1');
            console.log('🔥 Índice singletonId_1 destruido en caliente (upload-logo).');
        } catch (e) {
            // Se ignora silenciosamente si no existe
        }
        
        // FASE 5: Prioridad ABSOLUTA: header X-Empresa-Id, fallback a empresa del usuario
        const headerId = req.headers['x-empresa-id'] || req.headers['X-Empresa-Id'];
        const userEmpresaId = req.user && req.user.empresaId ? req.user.empresaId.toString() : null;
        
        // Limpiar y validar: header tiene prioridad, luego el usuario
        let targetId = limpiarEmpresaId(headerId) || userEmpresaId;
        
        if (!targetId) {
            return res.status(400).json({ 
                error: "No se pudo determinar la empresa. Selecciona una empresa específica o verifica tu sesión." 
            });
        }
        
        // Validar que sea un ObjectId válido
        if (!mongoose.Types.ObjectId.isValid(targetId)) {
            console.error('[Upload Logo] empresaId inválido:', targetId);
            return res.status(400).json({ error: 'ID de empresa inválido' });
        }
        
        console.log(`[Upload Logo] Subiendo logo para empresa: ${targetId} (Header: ${headerId || 'N/A'}, Usuario: ${userEmpresaId || 'N/A'})`);
        
        const b64 = Buffer.from(req.file.buffer).toString('base64');
        const dataURI = `data:${req.file.mimetype};base64,${b64}`;
        
        // Usar upsert: true para crear la configuración si no existe
        const config = await Configuracion.findOneAndUpdate(
            { empresaId: new mongoose.Types.ObjectId(targetId) },
            { $set: { logoBase64: dataURI } },
            { new: true, upsert: true, setDefaultsOnInsert: true }
        );
        
        console.log(`[Upload Logo] Logo guardado exitosamente para empresa: ${targetId}`);
        res.json({ message: 'Logo guardado exitosamente', logoBase64: config ? config.logoBase64 : null });
    } catch (err) { 
        console.error('[Upload Logo] Error:', err);
        console.error('[Upload Logo] Stack:', err.stack);
        res.status(500).json({ error: 'Error interno del servidor al subir el logo' }); 
    }
});

// --- SUBIR FAVICON ---
router.post('/upload-favicon', [isAdmin, upload.single('faviconFile')], async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No archivo' });
    try {
        // FASE 5: Prioridad ABSOLUTA: header X-Empresa-Id, fallback a empresa del usuario
        const headerId = req.headers['x-empresa-id'] || req.headers['X-Empresa-Id'];
        const userEmpresaId = req.user && req.user.empresaId ? req.user.empresaId.toString() : null;
        
        // Limpiar y validar: header tiene prioridad, luego el usuario
        let targetId = limpiarEmpresaId(headerId) || userEmpresaId;
        
        if (!targetId) {
            return res.status(400).json({ 
                error: "No se pudo determinar la empresa. Selecciona una empresa específica o verifica tu sesión." 
            });
        }
        
        console.log(`[Upload Favicon] Subiendo favicon para empresa: ${targetId} (Header: ${headerId || 'N/A'}, Usuario: ${userEmpresaId || 'N/A'})`);
        
        const b64 = Buffer.from(req.file.buffer).toString('base64');
        const dataURI = `data:${req.file.mimetype};base64,${b64}`;
        
        // Usar upsert: true para crear la configuración si no existe
        const config = await Configuracion.findOneAndUpdate(
            { empresaId: new mongoose.Types.ObjectId(targetId) }, 
            { $set: { faviconBase64: dataURI } },
            { new: true, upsert: true }
        );
        
        console.log(`[Upload Favicon] Favicon guardado exitosamente para empresa: ${targetId}`);
        res.json({ message: 'Favicon guardado exitosamente', faviconBase64: config.faviconBase64 });
    } catch (err) { 
        console.error('[Upload Favicon] Error:', err);
        res.status(500).json({ error: 'Error al subir el favicon', details: err.message }); 
    }
});

// ==========================================================
// --- NUEVO: GUARDAR CONFIGURACIÓN SMTP (NOTIFICACIONES EMAIL) ---
// ==========================================================
router.put('/notificaciones-email', isAdmin, async (req, res) => {
    try {
        const { enabled, smtpHost, smtpPort, smtpUser, smtpPass } = req.body;
        
        // FASE 5: Prioridad ABSOLUTA: header X-Empresa-Id, fallback a empresa del usuario
        const headerId = req.headers['x-empresa-id'] || req.headers['X-Empresa-Id'];
        const userEmpresaId = req.user && req.user.empresaId ? req.user.empresaId.toString() : null;
        
        // Limpiar y validar: header tiene prioridad, luego el usuario
        let targetId = limpiarEmpresaId(headerId) || userEmpresaId;
        
        if (!targetId) {
            return res.status(400).json({ 
                error: "No se pudo determinar la empresa. Selecciona una empresa específica o verifica tu sesión." 
            });
        }
        
        console.log(`[Config SMTP] Guardando configuración SMTP para empresa: ${targetId}`);
        
        // Validar que sea un ObjectId válido
        if (!mongoose.Types.ObjectId.isValid(targetId)) {
            console.error('[Config SMTP] empresaId inválido:', targetId);
            return res.status(400).json({ error: 'ID de empresa inválido' });
        }
        
        // Buscar empresa y actualizar configuración SMTP
        const empresa = await Empresa.findById(targetId);
        if (!empresa) {
            return res.status(404).json({ error: 'Empresa no encontrada' });
        }
        
        // Actualizar campo notificaciones.email
        empresa.notificaciones = empresa.notificaciones || {};
        if (enabled !== undefined) empresa.set('notificaciones.email.enabled', enabled);
        if (smtpHost !== undefined) empresa.set('notificaciones.email.smtpHost', smtpHost);
        if (smtpPort !== undefined) empresa.set('notificaciones.email.smtpPort', smtpPort);
        if (smtpUser !== undefined) empresa.set('notificaciones.email.smtpUser', smtpUser);
        if (smtpPass !== undefined) empresa.set('notificaciones.email.smtpPass', smtpPass);
        
        await empresa.save();
        
        console.log(`[Config SMTP] Configuración guardada exitosamente para empresa: ${targetId}`);
        
        // Devolver configuración sin contraseña por seguridad
        res.json({
            message: 'Configuración SMTP guardada exitosamente',
            notificacionesEmail: {
                enabled: empresa.notificaciones.email.enabled,
                smtpHost: empresa.notificaciones.email.smtpHost,
                smtpPort: empresa.notificaciones.email.smtpPort,
                smtpUser: empresa.notificaciones.email.smtpUser
            }
        });
    } catch (err) {
        console.error('[Config SMTP] Error:', err);
        res.status(500).json({ error: 'Error al guardar configuración SMTP', details: err.message });
    }
});

router.put('/notificaciones-email/firma', isAdmin, async (req, res) => {
    const signatureHtml = req.body?.firmaHTML ?? req.body?.signatureHtml;
    if (typeof signatureHtml !== 'string') {
        return res.status(400).json({ error: 'La firma debe enviarse como texto HTML.' });
    }
    if (signatureHtml.length > 30000) {
        return res.status(400).json({ error: 'La firma no puede exceder 30,000 caracteres.' });
    }

    const headerId = req.headers['x-empresa-id'] || req.headers['X-Empresa-Id'];
    const targetId = limpiarEmpresaId(headerId) || req.user?.empresaId?.toString();
    if (!targetId || !mongoose.Types.ObjectId.isValid(targetId)) {
        return res.status(400).json({ error: 'Selecciona una empresa válida para guardar la firma.' });
    }

    try {
        const safeSignature = sanitizeHtml(signatureHtml, {
            allowedTags: [
                'a', 'b', 'blockquote', 'br', 'caption', 'center', 'div', 'em',
                'font', 'h1', 'h2', 'h3', 'h4', 'hr', 'i', 'img', 'li', 'ol',
                'p', 'span', 'strong', 'table', 'tbody', 'td', 'tfoot', 'th',
                'thead', 'tr', 'u', 'ul'
            ],
            allowedAttributes: {
                a: ['href', 'name', 'target', 'rel', 'style'],
                div: ['align', 'style'],
                font: ['color', 'face', 'size', 'style'],
                img: ['src', 'alt', 'width', 'height', 'style'],
                p: ['align', 'style'],
                span: ['style'],
                table: ['align', 'border', 'cellpadding', 'cellspacing', 'style', 'width'],
                td: ['align', 'colspan', 'rowspan', 'style', 'valign', 'width'],
                th: ['align', 'colspan', 'rowspan', 'style', 'valign', 'width'],
                '*': ['style']
            },
            allowedStyles: {
                '*': {
                    'background-color': [/^#[0-9a-f]{3,8}$/i, /^rgb\(/i, /^transparent$/i],
                    'border': [/^[\w\s#().,-]+$/],
                    'color': [/^#[0-9a-f]{3,8}$/i, /^rgb\(/i, /^[a-z]+$/i],
                    'font-family': [/^[\w\s"',-]+$/],
                    'font-size': [/^[\d.]+(px|pt|em|%)$/],
                    'font-weight': [/^(normal|bold|[1-9]00)$/],
                    'height': [/^[\d.]+(px|pt|%)$/],
                    'max-width': [/^[\d.]+(px|pt|%)$/],
                    'text-align': [/^(left|center|right)$/],
                    'text-decoration': [/^(none|underline)$/],
                    'width': [/^[\d.]+(px|pt|%)$/]
                }
            },
            allowedSchemes: ['http', 'https', 'mailto', 'data'],
            allowedSchemesByTag: { img: ['http', 'https', 'data'] },
            allowProtocolRelative: false
        });
        const empresa = await Empresa.findById(targetId);
        if (!empresa) return res.status(404).json({ error: 'Empresa no encontrada.' });

        empresa.set('notificaciones.email.firmaHTML', safeSignature);
        empresa.set('notificaciones.email.signatureHtml', safeSignature);
        await empresa.save();
        return res.json({ success: true, firmaHTML: safeSignature, signatureHtml: safeSignature });
    } catch (error) {
        console.error('[Config firma email] Error al guardar:', error);
        return res.status(500).json({ error: 'No se pudo guardar la firma de correo.' });
    }
});

// ==========================================================
// --- NUEVO: PROBAR ENVÍO DE CORREO SMTP ---
// ==========================================================
router.post('/test-smtp', isAdmin, async (req, res) => {
    try {
        const { destinatario } = req.body;
        
        if (!destinatario) {
            return res.status(400).json({ error: 'El destinatario es requerido' });
        }
        
        // FASE 5: Prioridad ABSOLUTA: header X-Empresa-Id, fallback a empresa del usuario
        const headerId = req.headers['x-empresa-id'] || req.headers['X-Empresa-Id'];
        const userEmpresaId = req.user && req.user.empresaId ? req.user.empresaId.toString() : null;
        
        // Limpiar y validar: header tiene prioridad, luego el usuario
        let targetId = limpiarEmpresaId(headerId) || userEmpresaId;
        
        if (!targetId) {
            return res.status(400).json({ 
                error: "No se pudo determinar la empresa. Selecciona una empresa específica o verifica tu sesión." 
            });
        }
        
        console.log(`[Test SMTP] Enviando correo de prueba para empresa: ${targetId} a: ${destinatario}`);
        
        // Usar notificationService para enviar el correo
        const { enviarEmail } = require('../services/notificationService');
        
        await enviarEmail({
            empresaId: targetId,
            destinatario: destinatario,
            asunto: 'Prueba de configuración SMTP - FiaRecords',
            cuerpo: `
                <h2>Prueba de configuración SMTP</h2>
                <p>Este es un correo de prueba para verificar que la configuración SMTP de tu empresa está funcionando correctamente.</p>
                <p><strong>Empresa ID:</strong> ${targetId}</p>
                <p><strong>Fecha:</strong> ${new Date().toLocaleString()}</p>
                <p>Si recibes este correo, tu configuración SMTP es correcta.</p>
            `
        });
        
        console.log(`[Test SMTP] Correo de prueba enviado exitosamente`);
        res.json({ message: 'Correo de prueba enviado exitosamente' });
    } catch (err) {
        console.error('[Test SMTP] Error:', err);
        res.status(500).json({ error: 'Error al enviar correo de prueba', details: err.message });
    }
});

module.exports = router;