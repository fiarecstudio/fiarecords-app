const express = require('express');
const router = express.Router();
const multer = require('multer');
const pagoController = require('../controllers/pagoController');
const auth = require('../middleware/auth');
const { applyTenantFilter } = require('../middleware/tenantFilter');

const requirePagoAccess = (req, res, next) => {
    const usuario = req.user;
    const permisos = Array.isArray(usuario?.permisos) ? usuario.permisos : [];
    const autorizadoPorRol = Boolean(usuario?.isSuperAdmin) ||
        ['admin', 'superadmin'].includes(String(usuario?.role || '').toLowerCase());
    const autorizadoPorPermiso = permisos.some(permiso =>
        ['pagos', 'cobranza'].includes(String(permiso).toLowerCase())
    );
    if (!autorizadoPorRol && !autorizadoPorPermiso) {
        return res.status(403).json({ success: false, error: 'No tienes permiso para acceder a pagos.' });
    }
    return next();
};

const MIME_TYPES_COMPROBANTE = new Set([
    'application/pdf',
    'image/jpeg',
    'image/png',
    'image/webp'
]);
const uploadComprobante = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024, files: 1 },
    fileFilter: (req, file, callback) => {
        if (!MIME_TYPES_COMPROBANTE.has(file.mimetype)) {
            return callback(Object.assign(
                new Error('El comprobante debe ser PDF, JPG, PNG o WEBP.'),
                { statusCode: 415 }
            ));
        }
        return callback(null, true);
    }
});

const manejarCargaComprobante = (req, res, next) => {
    uploadComprobante.single('comprobante')(req, res, error => {
        if (!error) return next();
        if (error.code === 'LIMIT_FILE_SIZE') {
            return res.status(413).json({
                success: false,
                error: 'El comprobante no debe exceder 10 MB.'
            });
        }
        return res.status(error.statusCode || 400).json({
            success: false,
            error: error.message || 'No se pudo recibir el comprobante.'
        });
    });
};

// ==========================================
// RUTAS DE PAGOS (Colección Independiente)
// ==========================================
router.use(auth, applyTenantFilter, requirePagoAccess);

router.post(
    '/extraer-comprobante',
    manejarCargaComprobante,
    pagoController.extraerComprobantePago
);

// Obtener todos los pagos (con filtro de empresa)
router.get('/', pagoController.obtenerPagos);

router.get('/todos', pagoController.obtenerPagos);

// Obtener pagos de una póliza específica
router.get('/poliza/:polizaId', pagoController.obtenerPagosPorPoliza);

// Obtener un pago por ID
router.get('/:id', pagoController.obtenerPagoPorId);

// Crear un nuevo pago
router.post('/', pagoController.crearPago);

// Actualizar un pago
router.put('/:id', pagoController.actualizarPago);

// Eliminar un pago (soft delete)
router.delete('/:id', pagoController.eliminarPago);

module.exports = router;
