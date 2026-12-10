const express = require('express');
const router = express.Router();
const multer = require('multer');
const pagoController = require('../controllers/pagoController');
const auth = require('../middleware/auth');
const { applyTenantFilter } = require('../middleware/tenantFilter');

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

router.post(
    '/extraer-comprobante',
    auth,
    applyTenantFilter,
    manejarCargaComprobante,
    pagoController.extraerComprobantePago
);

// Obtener todos los pagos (con filtro de empresa)
router.get('/', auth, applyTenantFilter, pagoController.obtenerPagos);

router.get('/todos', auth, applyTenantFilter, pagoController.obtenerPagos);

// Obtener pagos de una póliza específica
router.get('/poliza/:polizaId', auth, applyTenantFilter, pagoController.obtenerPagosPorPoliza);

// Obtener un pago por ID
router.get('/:id', auth, applyTenantFilter, pagoController.obtenerPagoPorId);

// Crear un nuevo pago
router.post('/', auth, applyTenantFilter, pagoController.crearPago);

// Actualizar un pago
router.put('/:id', auth, applyTenantFilter, pagoController.actualizarPago);

// Eliminar un pago (soft delete)
router.delete('/:id', auth, applyTenantFilter, pagoController.eliminarPago);

module.exports = router;
