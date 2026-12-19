const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');

const auth = require('../middleware/auth');
const { applyTenantFilter } = require('../middleware/tenantFilter');
const polizaController = require('../controllers/polizaController');
const pdfPolizaExtractor = require('../services/pdfPolizaExtractor');
const Poliza = require('../models/Poliza');
const Notificacion = require('../models/Notificacion');

const requireCompanyAdmin = (req, res, next) => {
    if (req.user?.role !== 'admin' || !(req.user?.empresaId || req.empresaId)) {
        return res.status(403).json({
            success: false,
            error: 'Acceso denegado. Solo administradores de una empresa pueden actualizar sus pólizas vencidas.'
        });
    }
    return next();
};

/**
 * Normaliza el texto del PDF respetando saltos de línea vitales
 */
function normalizeText(text) {
    return text
        .replace(/\r\n/g, '\n')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n[ \t]+/g, '\n')
        .replace(/\t+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .replace(/\u00A0/g, ' ')
        .replace(/[\u200B-\u200F\uFEFF]/g, '')
        .replace(/[ \t]{2,}/g, ' ')
        .trim();
}

router.get('/auditoria-fechas', auth, applyTenantFilter, polizaController.auditarFechasPolizas);
router.get('/auditoria-vencidas-reales', auth, applyTenantFilter, polizaController.auditarVencidasReales);
router.post('/limpieza-vencidas', auth, requireCompanyAdmin, applyTenantFilter, polizaController.actualizarPolizasVencidas);

const upload = multer({ 
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 } // 10MB
});
const tiposImportacion = {
    '.xlsx': new Set([
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'application/octet-stream'
    ]),
    '.xls': new Set(['application/vnd.ms-excel', 'application/octet-stream']),
    '.csv': new Set([
        'text/csv',
        'application/csv',
        'text/plain',
        'application/vnd.ms-excel',
        'application/octet-stream'
    ])
};
const uploadExcel = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024, files: 1 },
    fileFilter: (req, file, callback) => {
        const extension = path.extname(file.originalname || '').toLowerCase();
        const allowedMimeTypes = tiposImportacion[extension];
        if (!allowedMimeTypes || !allowedMimeTypes.has(file.mimetype.toLowerCase())) {
            return callback(Object.assign(
                new Error('El archivo debe ser un .xlsx, .xls o .csv con su tipo MIME correspondiente.'),
                { statusCode: 415 }
            ));
        }
        return callback(null, true);
    }
});
const manejarCargaExcel = (req, res, next) => {
    uploadExcel.single('archivo')(req, res, error => {
        if (!error) return next();
        const statusCode = error.code === 'LIMIT_FILE_SIZE' ? 413 : (error.statusCode || 400);
        return res.status(statusCode).json({
            success: false,
            error: statusCode === 413 ? 'El archivo no debe exceder 10 MB.' : error.message
        });
    });
};
const uploadComprobantesPago = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024, files: 10 }
});
const uploadDocumentoPolizaPdf = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024, files: 1 },
    fileFilter: (req, file, callback) => {
        if (file.mimetype !== 'application/pdf') {
            return callback(Object.assign(new Error('El documento debe ser un PDF.'), { statusCode: 415 }));
        }
        return callback(null, true);
    }
});
const manejarCargaDrive = (middleware, field) => (req, res, next) => {
    middleware.single(field)(req, res, error => {
        if (!error) return next();
        const statusCode = error.code === 'LIMIT_FILE_SIZE' ? 413 : (error.statusCode || 400);
        const message = statusCode === 413
            ? 'El archivo no debe exceder 5 MB.'
            : error.message || 'No se pudo recibir el archivo.';
        console.error('[Drive pólizas]', {
            event: 'rejected',
            tipo: field === 'pdf' ? 'renovacion' : field === 'pdfOficial' ? 'endoso' : String(req.body?.tipo || 'poliza'),
            polizaId: String(req.params.id || ''),
            code: error.code || statusCode,
            message
        });
        return res.status(statusCode).json({
            success: false,
            driveStatus: 'error',
            error: message
        });
    });
};
const manejarCargaComprobantesPago = (req, res, next) => {
    uploadComprobantesPago.fields([
        { name: 'comprobantes', maxCount: 10 },
        { name: 'comprobante', maxCount: 1 }
    ])(req, res, error => {
        if (!error) return next();
        const statusCode = error.code === 'LIMIT_FILE_SIZE' ? 413 : (error.statusCode || 400);
        const message = statusCode === 413
            ? 'Cada comprobante debe ser válido y no exceder 5 MB.'
            : error.message || 'No se pudieron recibir los comprobantes.';
        console.error('[Drive pólizas]', {
            event: 'rejected',
            tipo: 'comprobante',
            polizaId: String(req.params.id || ''),
            code: error.code || statusCode,
            message
        });
        return res.status(statusCode).json({
            success: false,
            driveStatus: 'error',
            error: message
        });
    });
};

// ==========================================
// RUTAS DE PÓLIZAS
// ==========================================
router.post('/previsualizar-emisiones', auth, applyTenantFilter, manejarCargaExcel, polizaController.previsualizarEmisionesExcel);
router.post('/confirmar-emisiones', auth, applyTenantFilter, polizaController.confirmarEmisionesExcel);
router.post('/importar-excel', auth, applyTenantFilter, manejarCargaExcel, polizaController.importarPolizasExcel);
router.post('/calcular-vista-previa', auth, applyTenantFilter, polizaController.calcularVistaPreviaPoliza);
router.get('/flotillas/cliente/:clienteId', auth, applyTenantFilter, polizaController.obtenerFlotillasCliente);
router.post('/flotillas', auth, applyTenantFilter, polizaController.crearFlotilla);
router.put('/flotillas/:flotillaId', auth, applyTenantFilter, polizaController.actualizarFlotilla);
router.post('/', auth, applyTenantFilter, polizaController.crearPoliza);
router.get('/', auth, applyTenantFilter, polizaController.obtenerPolizas);

// ==========================================
// RUTAS ESPECÍFICAS - DEBEN IR ANTES DE /:id
// ==========================================
router.post('/pagos/masivo', auth, applyTenantFilter, upload.single('comprobante'), polizaController.registrarPagosMasivos);
router.get('/comprobantes/:filename', auth, applyTenantFilter, polizaController.obtenerComprobantePago);
router.get('/comprobantes-drive/:fileId', auth, applyTenantFilter, polizaController.obtenerComprobantePagoDrive);
router.get('/metricas-seguros', auth, applyTenantFilter, polizaController.obtenerMetricasSeguros);
router.get('/dashboard-metrics', auth, applyTenantFilter, polizaController.obtenerMetricasDashboardPredictivo);
router.post('/:id/documentos-drive', auth, applyTenantFilter, manejarCargaDrive(uploadDocumentoPolizaPdf, 'archivo'), polizaController.subirDocumentoPolizaDrive);
router.delete('/:id/documentos-drive/:fileId', auth, applyTenantFilter, polizaController.quitarDocumentoPolizaDrive);
router.get('/:id/documentos-drive/:fileId', auth, applyTenantFilter, polizaController.obtenerDocumentoPolizaDrive);
router.post('/:id/resolver-cobranza', auth, applyTenantFilter, manejarCargaComprobantesPago, polizaController.resolverCobranzaConPago);
router.post('/:id/enviar-aviso-pago', auth, applyTenantFilter, polizaController.enviarAvisoPago);
router.post('/:id/unidades/bulk', auth, applyTenantFilter, polizaController.importarUnidadesFlotillaMasivo);
router.post('/:id/unidades', auth, applyTenantFilter, polizaController.agregarUnidadFlotilla);
router.put('/:id/unidades/:unidadId', auth, applyTenantFilter, polizaController.actualizarUnidadFlotilla);
router.patch('/:id/unidades/:unidadId/baja', auth, applyTenantFilter, polizaController.darDeBajaUnidadFlotilla);
router.post('/:id/endosos', auth, applyTenantFilter, manejarCargaDrive(uploadDocumentoPolizaPdf, 'pdfOficial'), polizaController.agregarEndoso);
router.put('/:id/endosos/:endosoId/estatus', auth, applyTenantFilter, polizaController.actualizarEndosoPagado);
router.post('/:id/endosos/:endosoId/aviso-pago', auth, applyTenantFilter, polizaController.enviarAvisoPagoEndoso);
router.delete('/:id/endosos/:endosoId', auth, applyTenantFilter, polizaController.eliminarEndoso);
router.post('/:id/notas', auth, applyTenantFilter, polizaController.agregarNotaPoliza);
router.post('/:id/recordatorios', auth, applyTenantFilter, polizaController.programarRecordatorioPersonalizado);
router.delete('/:id/recordatorios/:recordatorioId', auth, applyTenantFilter, polizaController.cancelarRecordatorioPersonalizado);
router.get('/cobranza-diaria', auth, applyTenantFilter, polizaController.obtenerCobranzaDiaria);
router.put('/cobranza-diaria/:polizaId/resolver', auth, applyTenantFilter, polizaController.resolverCobranzaConPago);

router.get('/agenda/eventos', auth, polizaController.obtenerEventosAgenda);
router.get('/migrar-fechas-agenda', auth, polizaController.migrarFechasAgenda);
router.get('/migrar-asesor-historico', auth, async (req, res) => {
    try {
        console.log('[Migración asesorId] Iniciando migración...');
        console.log('[Migración asesorId] Usuario:', req.user);
        
        // Verificar que el usuario sea admin
        if (req.user.role !== 'admin') {
            console.log('[Migración asesorId] Acceso denegado: usuario no es admin');
            return res.status(403).json({ 
                error: 'Acceso denegado. Solo administradores pueden ejecutar esta migración.' 
            });
        }

        const empresaId = req.user.empresaId;
        const adminId = req.user._id || req.user.id;
        
        console.log('[Migración asesorId] empresaId:', empresaId);
        console.log('[Migración asesorId] adminId:', adminId);

        // Buscar pólizas sin asesorId (campo no existe o null)
        const filtro = {
            empresaId,
            $or: [
                { asesorId: { $exists: false } },
                { asesorId: null }
            ]
        };

        console.log('[Migración asesorId] Filtro de búsqueda:', JSON.stringify(filtro));

        const resultado = await Poliza.updateMany(
            filtro,
            { asesorId: adminId }
        );

        console.log('[Migración asesorId] Resultado:', resultado);

        res.json({
            success: true,
            mensaje: 'Migración completada exitosamente',
            polizasActualizadas: resultado.modifiedCount
        });
    } catch (error) {
        console.error('[Migración asesorId] Error detallado:', error);
        console.error('[Migración asesorId] Stack trace:', error.stack);
        res.status(500).json({ 
            error: 'Error al ejecutar migración', 
            details: error.message,
            stack: error.stack
        });
    }
});

// ==========================================
// FASE 9: COBRANZA DIARIA (DEBE ESTAR ANTES DE /:id)
// ==========================================
router.get('/reporte-cobranza', auth, applyTenantFilter, polizaController.obtenerReporteCobranza);
router.put('/:id/recibos/:reciboIndex/referencias', auth, applyTenantFilter, polizaController.actualizarDatosPagoRecibo);
router.post('/:id/recibos/:reciboIndex/whatsapp', auth, applyTenantFilter, polizaController.registrarEventoWhatsAppCobranza);
router.put('/:id/recibos/:reciboIndex/nota', auth, applyTenantFilter, polizaController.guardarNotaCobranza);
router.put('/:id/recibos/:reciboIndex/estatus', auth, applyTenantFilter, polizaController.actualizarEstatusReciboReporte);
router.delete('/:id/recibos/:reciboIndex/pago', auth, applyTenantFilter, polizaController.eliminarPago);
router.put('/:id/enlace-pago', auth, applyTenantFilter, polizaController.actualizarEnlacePago);

router.put('/:id/recalcular', auth, applyTenantFilter, polizaController.recalcularRecibos);
router.put('/:id/cancelar', auth, applyTenantFilter, polizaController.cancelarPoliza);
router.get('/:id/tarjeta-desencriptada', auth, applyTenantFilter, polizaController.obtenerDatosTarjetaDesencriptados);
router.get('/:id', auth, applyTenantFilter, polizaController.obtenerPolizaPorId);
router.put('/:id', auth, applyTenantFilter, polizaController.actualizarPoliza);
router.delete('/:id', auth, applyTenantFilter, polizaController.eliminarPoliza);

// ==========================================
// FASE 2: PAPELERA DE RECICLAJE
// ==========================================
router.get('/papelera/recuperar', auth, applyTenantFilter, polizaController.obtenerPapelera);
router.put('/papelera/restaurar/:id', auth, applyTenantFilter, polizaController.restaurarPoliza);
router.delete('/papelera/definitivo/:id', auth, applyTenantFilter, polizaController.eliminarDefinitivamente);

// ==========================================
// FASE 3: HISTORIAL DE NOTIFICACIONES
// ==========================================
router.get('/:id/notificaciones', auth, async (req, res) => {
    try {
        const polizaId = req.params.id;
        const empresaId = req.user.empresaId;

        const poliza = await Poliza.findOne({ _id: polizaId, empresaId });
        if (!poliza) {
            return res.status(404).json({ error: 'Póliza no encontrada' });
        }

        const notificaciones = await Notificacion.find({ polizaId, empresaId })
            .sort({ createdAt: -1 })
            .limit(20);

        res.json(notificaciones);
    } catch (error) {
        console.error('[Notificaciones] Error:', error);
        res.status(500).json({ error: 'Error al obtener notificaciones', details: error.message });
    }
});

// ==========================================
// FASE 4: GESTIÓN DE PAGOS
// ==========================================
router.post('/:id/pagos', auth, applyTenantFilter, polizaController.registrarPago);
router.delete('/:id/pagos/:pagoIndex', auth, applyTenantFilter, polizaController.eliminarPago);
router.put('/:id/proximo-pago', auth, applyTenantFilter, polizaController.actualizarProximoPago);

// FASE 7: RENOVACIÓN DE PAGO
router.put('/:id/renovar-pago', auth, applyTenantFilter, polizaController.renovarPago);

// FASE 8: RENOVACIÓN DE PÓLIZA (CRM)
router.post('/:id/renovar-manual', auth, applyTenantFilter, polizaController.renovarPolizaManual);
router.post('/:id/renovar', auth, applyTenantFilter, manejarCargaDrive(uploadDocumentoPolizaPdf, 'pdf'), polizaController.renovarPoliza);

// FASE 5: NOTIFICACIONES MANUALES
router.post('/:id/notificar-manual', auth, applyTenantFilter, polizaController.enviarRecordatorioManual);
router.post('/enviar-recordatorio', auth, applyTenantFilter, polizaController.enviarRecordatorioCorreo);

// FASE 6: MÉTRICAS DEL DASHBOARD DE SEGUROS
router.get('/dashboard/metricas', auth, applyTenantFilter, polizaController.obtenerMetricasSeguros);

// ==========================================
// RUTAS PARA EXPORTACIÓN DE REPORTES
// ==========================================
router.get('/exportar/excel', auth, applyTenantFilter, polizaController.exportarReporteExcel);
router.get('/exportar/pdf', auth, applyTenantFilter, polizaController.exportarReportePDF);

// ==========================================
// RUTA PARA ASIGNAR ASESOR A PÓLIZA
// ==========================================
router.put('/:id/asignar-asesor', auth, applyTenantFilter, polizaController.asignarAsesor);

const extraerDatosPdf = async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: 'No se proporcionó archivo' });
        }
        const datos = await pdfPolizaExtractor.extraerDatosPolizaPdf(req.file.buffer);
        return res.json({ success: true, datos });
    } catch (error) {
        console.error('[Extraer Datos PDF] Error:', error.message);
        const errorDetails = [error.code, error.status, error.statusCode, error.message]
            .filter(Boolean)
            .map(value => String(value))
            .join(' ');
        if (error.code === 'GEMINI_TEMPORARILY_SATURATED'
            || /"code"\s*:\s*503|\b503\b|\b429\b|\bUNAVAILABLE\b|\bRESOURCE_EXHAUSTED\b|high\s+demand/i.test(errorDetails)) {
            return res.status(503).json({
                success: false,
                message: 'Los servidores de lectura con IA están saturados en este momento. Presiona "Procesar" nuevamente en unos segundos.'
            });
        }
        return res.status(error.statusCode || 500).json({
            success: false,
            message: error.message || 'No se pudo extraer la póliza del PDF.'
        });
    }
};

router.post('/extraer-datos', auth, applyTenantFilter, upload.single('archivo'), extraerDatosPdf);
router.post('/extraer-pdf', auth, applyTenantFilter, upload.single('archivo'), extraerDatosPdf);

module.exports = router;