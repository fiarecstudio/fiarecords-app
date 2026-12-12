const Pago = require('../models/Pago');
const Poliza = require('../models/Poliza');
const comprobantePagoExtractor = require('../services/comprobantePagoExtractor');

const obtenerEmpresaIdUsuario = req => req.user?.empresaId || req.tenantFilter?.empresaId || null;
const buscarPolizaDeEmpresa = (polizaId, empresaId) => Poliza.findOne({
    _id: polizaId,
    empresaId,
    deletedAt: null
});

// ==========================================
// CRUD BÁSICO DE PAGOS
// ==========================================

const extraerComprobantePago = async (req, res) => {
    const buffer = req.file?.buffer;
    try {
        if (!req.file || !Buffer.isBuffer(buffer)) {
            return res.status(400).json({
                success: false,
                error: 'Selecciona un archivo PDF o imagen para analizar.'
            });
        }
        const datos = await comprobantePagoExtractor.extraerComprobantePago(
            buffer,
            req.file.mimetype
        );
        return res.json({ success: true, datos });
    } catch (error) {
        return res.status(error.statusCode || 500).json({
            success: false,
            error: error.statusCode
                ? error.message
                : 'No se pudo analizar el comprobante.'
        });
    } finally {
        if (Buffer.isBuffer(buffer)) buffer.fill(0);
        if (req.file) req.file.buffer = null;
    }
};

const obtenerPagos = async (req, res) => {
    try {
        const empresaId = obtenerEmpresaIdUsuario(req);
        if (!empresaId) return res.status(403).json({ error: 'No se pudo determinar la empresa del usuario.' });
        const filtroPagos = {
            empresaId,
            deletedAt: null
        };

        const pagos = await Pago.find(filtroPagos)
            .populate({ path: 'polizaId', select: 'numeroPoliza cliente aseguradora', match: { empresaId } })
            .sort({ fechaPago: -1 })
            .lean();

        res.json(pagos.filter(pago => pago.polizaId));
    } catch (error) {
        console.error('Error al obtener pagos:', error);
        res.status(500).json({ error: 'Error al obtener pagos', details: error.message });
    }
};

const obtenerPagoPorId = async (req, res) => {
    try {
        const { id } = req.params;
        const empresaId = obtenerEmpresaIdUsuario(req);
        if (!empresaId) return res.status(403).json({ error: 'No se pudo determinar la empresa del usuario.' });

        const pago = await Pago.findOne({ 
            _id: id,
            empresaId,
            deletedAt: null 
        }).populate({ path: 'polizaId', select: 'numeroPoliza cliente aseguradora', match: { empresaId } });

        if (!pago) {
            return res.status(404).json({ error: 'Pago no encontrado' });
        }
        if (!pago.polizaId) return res.status(404).json({ error: 'Póliza del pago no encontrada en tu empresa.' });

        res.json(pago);
    } catch (error) {
        console.error('Error al obtener pago:', error);
        res.status(500).json({ error: 'Error al obtener pago', details: error.message });
    }
};

const crearPago = async (req, res) => {
    try {
        const { polizaId, monto, fechaPago, metodoPago, nota, estado } = req.body;
        const empresaId = obtenerEmpresaIdUsuario(req);
        const montoNumerico = Number(monto);
        const fechaNumerica = fechaPago ? new Date(fechaPago) : new Date();
        if (!empresaId) return res.status(403).json({ error: 'No se pudo determinar la empresa del usuario.' });
        if (!Number.isFinite(montoNumerico) || montoNumerico <= 0) {
            return res.status(400).json({ error: 'El monto debe ser un número mayor que cero.' });
        }
        if (Number.isNaN(fechaNumerica.getTime())) {
            return res.status(400).json({ error: 'La fecha de pago no es válida.' });
        }

        // Verificar que la póliza existe y pertenece a la empresa
        const poliza = await buscarPolizaDeEmpresa(polizaId, empresaId);

        if (!poliza) {
            return res.status(404).json({ error: 'Póliza no encontrada o no pertenece a tu empresa' });
        }

        // Crear nuevo pago
        const nuevoPago = new Pago({
            empresaId,
            polizaId,
            monto: montoNumerico,
            fechaPago: fechaNumerica,
            metodoPago: metodoPago || 'efectivo',
            nota: nota || '',
            estado: estado || 'pagado'
        });

        await nuevoPago.save();

        // Actualizar campos financieros de la póliza
        if (!poliza.saldoRestante || poliza.saldoRestante === 0) {
            poliza.saldoRestante = poliza.primaTotal;
        }

        poliza.saldoRestante -= parseFloat(monto);

        if (poliza.saldoRestante <= 0) {
            poliza.estadoPago = 'pagado_completo';
            poliza.saldoRestante = 0;
        } else {
            poliza.estadoPago = 'al_corriente';
        }

        await poliza.save();

        res.status(201).json({ message: 'Pago creado correctamente', pago: nuevoPago });
    } catch (error) {
        console.error('Error al crear pago:', error);
        res.status(500).json({ error: 'Error al crear pago', details: error.message });
    }
};

const actualizarPago = async (req, res) => {
    try {
        const { id } = req.params;
        const { monto, fechaPago, metodoPago, nota, estado } = req.body;
        const empresaId = obtenerEmpresaIdUsuario(req);
        if (!empresaId) return res.status(403).json({ error: 'No se pudo determinar la empresa del usuario.' });

        const pago = await Pago.findOne({ 
            _id: id, 
            empresaId, 
            deletedAt: null 
        });

        if (!pago) {
            return res.status(404).json({ error: 'Pago no encontrado' });
        }
        if (!await buscarPolizaDeEmpresa(pago.polizaId, empresaId)) {
            return res.status(404).json({ error: 'Póliza del pago no encontrada en tu empresa.' });
        }

        // Actualizar campos
        if (monto !== undefined) {
            const montoNumerico = Number(monto);
            if (!Number.isFinite(montoNumerico) || montoNumerico < 0) {
                return res.status(400).json({ error: 'El monto debe ser un número mayor o igual a cero.' });
            }
            pago.monto = montoNumerico;
        }
        if (fechaPago !== undefined) {
            const fechaNumerica = new Date(fechaPago);
            if (Number.isNaN(fechaNumerica.getTime())) {
                return res.status(400).json({ error: 'La fecha de pago no es válida.' });
            }
            pago.fechaPago = fechaNumerica;
        }
        if (metodoPago !== undefined) pago.metodoPago = metodoPago;
        if (nota !== undefined) pago.nota = nota;
        if (estado !== undefined) pago.estado = estado;

        await pago.save();

        res.json({ message: 'Pago actualizado correctamente', pago });
    } catch (error) {
        console.error('Error al actualizar pago:', error);
        res.status(500).json({ error: 'Error al actualizar pago', details: error.message });
    }
};

const eliminarPago = async (req, res) => {
    try {
        const { id } = req.params;
        const empresaId = obtenerEmpresaIdUsuario(req);
        if (!empresaId) return res.status(403).json({ error: 'No se pudo determinar la empresa del usuario.' });

        const pago = await Pago.findOne({ 
            _id: id, 
            empresaId, 
            deletedAt: null 
        });

        if (!pago) {
            return res.status(404).json({ error: 'Pago no encontrado' });
        }
        if (!await buscarPolizaDeEmpresa(pago.polizaId, empresaId)) {
            return res.status(404).json({ error: 'Póliza del pago no encontrada en tu empresa.' });
        }

        // Soft delete
        pago.deletedAt = new Date();
        await pago.save();

        res.json({ message: 'Pago eliminado correctamente' });
    } catch (error) {
        console.error('Error al eliminar pago:', error);
        res.status(500).json({ error: 'Error al eliminar pago', details: error.message });
    }
};

const obtenerPagosPorPoliza = async (req, res) => {
    try {
        const { polizaId } = req.params;
        const empresaId = obtenerEmpresaIdUsuario(req);
        if (!empresaId) return res.status(403).json({ error: 'No se pudo determinar la empresa del usuario.' });

        const poliza = await buscarPolizaDeEmpresa(polizaId, empresaId);
        if (!poliza) return res.status(404).json({ error: 'Póliza no encontrada en tu empresa.' });

        const pagos = await Pago.find({ 
            polizaId, 
            empresaId,
            deletedAt: null 
        }).sort({ fechaPago: -1 }).lean();

        res.json(pagos);
    } catch (error) {
        console.error('Error al obtener pagos de póliza:', error);
        res.status(500).json({ error: 'Error al obtener pagos de póliza', details: error.message });
    }
};

module.exports = {
    extraerComprobantePago,
    obtenerPagos,
    obtenerPagoPorId,
    crearPago,
    actualizarPago,
    eliminarPago,
    obtenerPagosPorPoliza
};
