const mongoose = require('mongoose');

const archivoComprobanteSchema = new mongoose.Schema({
    driveFileId: { type: String, required: true, trim: true },
    url: { type: String, required: true, trim: true },
    nombreOriginal: { type: String, required: true, trim: true, maxlength: 200 },
    mimeType: { type: String, required: true, trim: true, maxlength: 100 },
    peso: { type: Number, required: true, min: 0 },
    hash: { type: String, trim: true, maxlength: 64 },
    vigencia: { type: String, trim: true, maxlength: 20 }
}, { _id: true });

const documentoDriveSchema = new mongoose.Schema({
    driveFileId: { type: String, required: true, trim: true },
    tipo: { type: String, enum: ['poliza', 'renovacion', 'endoso', 'otro'], required: true },
    url: { type: String, required: true, trim: true },
    nombreOriginal: { type: String, required: true, trim: true, maxlength: 200 },
    mimeType: { type: String, required: true, trim: true, maxlength: 100 },
    peso: { type: Number, required: true, min: 0 },
    hash: { type: String, required: true, trim: true, maxlength: 64 },
    vigencia: { type: String, trim: true, maxlength: 20 },
    origen: { type: String, enum: ['sistema', 'aseguradora'], default: 'aseguradora' },
    subtipo: { type: String, enum: ['endoso', 'alta', 'baja', 'alta_masiva', null], default: null },
    referenciaMovimientoId: { type: String, trim: true, default: null },
    subidoEn: { type: Date, default: Date.now }
}, { _id: true });

const driveSubcarpetasSchema = new mongoose.Schema({
    poliza: { type: String, trim: true },
    pagos: { type: String, trim: true },
    endosos: { type: String, trim: true },
    otros: { type: String, trim: true },
    movimientosFlotilla: { type: String, trim: true }
}, { _id: false });

// ==========================================
// SUBDOCUMENTO: RECIBO (FASE 1 - NUEVO)
// ==========================================
const reciboSchema = new mongoose.Schema({
    numeroRecibo: {
        type: String
    },
    periodoCobertura: {
        type: String,
        required: true,
        trim: true
    },
    montoRecibo: {
        type: Number,
        required: true,
        min: [0, 'El monto del recibo debe ser mayor o igual a 0']
    },
    montoPagado: {
        type: Number,
        min: [0, 'El monto pagado del recibo debe ser mayor o igual a 0']
    },
    montoOriginal: {
        type: Number,
        min: [0, 'El monto original del recibo debe ser mayor o igual a 0'],
        default: null
    },
    ajuste: {
        type: Number,
        default: 0
    },
    montoOriginalRecibo: {
        type: Number,
        min: [0, 'El monto original del recibo debe ser mayor o igual a 0'],
        default: null
    },
    liquidadoConAjuste: {
        type: Boolean,
        default: false
    },
    diferenciaAjuste: {
        type: Number,
        default: 0
    },
    notaAjuste: {
        type: String,
        trim: true,
        default: ''
    },
    montoPagoNeto: {
        type: Number,
        min: [0, 'El pago neto del recibo debe ser mayor o igual a 0']
    },
    montoEsperado: {
        type: Number,
        min: [0, 'El monto esperado debe ser mayor o igual a 0'],
        default: null
    },
    referenciaPago: {
        type: String,
        trim: true,
        default: ''
    },
    referenciaTransaccion: {
        type: String,
        trim: true,
        default: ''
    },
    convenio: {
        type: String,
        trim: true,
        default: ''
    },
    cuentaPago: {
        type: String,
        trim: true,
        default: ''
    },
    fechaEmision: {
        type: Date,
        default: Date.now
    },
    fechaVencimientoRecibo: {
        type: Date,
        required: true
    },
    fechaFinGraciaRecibo: {
        type: Date
    },
    fechaPago: {
        type: Date,
        default: null
    },
    estadoRecibo: {
        type: String,
        enum: ['pendiente', 'pagado', 'atrasado', 'cancelado'],
        default: 'pendiente'
    },
    metodoPago: {
        type: String,
        trim: true
    },
    reciboUrl: {
        type: String,
        trim: true
    },
    comprobante: {
        type: String,
        trim: true
    },
    comprobantes: {
        type: [{ type: String, trim: true }],
        default: []
    },
    archivosComprobante: {
        type: [archivoComprobanteSchema],
        default: []
    },
    notas: {
        type: String,
        trim: true
    },
    enlacePago: {
        type: String,
        trim: true,
        default: null
    },
    comentarioCobranza: {
        type: String,
        trim: true
    },
    gestorCobranza: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Usuario'
    },
    historialComentarios: [{
        texto: String,
        fecha: { type: Date, default: Date.now },
        gestor: { type: mongoose.Schema.Types.ObjectId, ref: 'Usuario' },
        tipo: {
            type: String,
            enum: ['pago', 'nota', 'recordatorio', 'correo', 'sistema'],
            default: 'nota'
        }
    }],
    registradoPor: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Usuario'
    },
    registradoPorNombre: { type: String, trim: true, maxlength: 120 },
    folioAseguradora: { type: String, trim: true, maxlength: 120 },
    motivo: { type: String, trim: true, maxlength: 500 },
    historialNotificaciones: [{
        fecha: {
            type: Date,
            default: Date.now
        },
        tipo: {
            type: String,
            enum: ['vencimiento_recibo', 'pago_pendiente', 'recordatorio_manual'],
            required: true
        },
        canal: {
            type: String,
            enum: ['email', 'whatsapp', 'sms'],
            required: true
        },
        mensaje: {
            type: String,
            required: true
        },
        estado: {
            type: String,
            enum: ['enviada', 'fallida'],
            default: 'enviada'
        },
        diasRestantes: {
            type: Number,
            default: 0
        },
        numeroRecibo: {
            type: String,
            trim: true
        },
        enviadoManualmente: {
            type: Boolean,
            default: false
        }
    }],
    movimientoUnidad: {
        tipo: { type: String, enum: ['Alta', 'Baja'] },
        inciso: { type: String, trim: true },
        vehiculo: { type: String, trim: true },
        placas: { type: String, trim: true },
        serie: { type: String, trim: true },
        motor: { type: String, trim: true },
        modelo: { type: String, trim: true },
        fechaEfecto: { type: Date },
        primaNetaUnidad: { type: Number, min: 0 },
        derechoUnidad: { type: Number, min: 0 },
        derechoDevengado: { type: Boolean, default: false },
        derechoConservado: { type: Number, min: 0, default: 0 },
        montoAjuste: { type: Number, min: 0 },
        primaTotalAntes: { type: Number, min: 0 },
        primaTotalDespues: { type: Number, min: 0 },
        motivo: { type: String, trim: true, maxlength: 500 },
        folioAseguradora: { type: String, trim: true, maxlength: 120 },
        notas: { type: String, trim: true, maxlength: 2000 },
        registradoPorNombre: { type: String, trim: true, maxlength: 120 },
        registradoPor: { type: mongoose.Schema.Types.ObjectId, ref: 'Usuario' }
    }
}, { _id: true });

// ==========================================
// SUBDOCUMENTO: RENOVACION (FASE 1 - NUEVO)
// ==========================================
const renovacionSchema = new mongoose.Schema({
    anioRenovacion: {
        type: Number,
        required: true
    },
    fechaRenovacion: {
        type: Date,
        default: Date.now
    },
    primaAnterior: {
        type: Number,
        required: true
    },
    primaNueva: {
        type: Number,
        required: true
    },
    documentoDriveId: {
        type: String,
        trim: true
    },
    motivoRenovacion: {
        type: String,
        enum: ['renovacion_normal', 'cambio_cobertura', 'cambio_aseguradora', 'cambio_prima'],
        default: 'renovacion_normal'
    },
    notas: {
        type: String,
        trim: true
    },
    estadoRenovacion: {
        type: String,
        enum: ['pendiente', 'en_proceso', 'completada', 'cancelada'],
        default: 'pendiente'
    }
}, { _id: true });

const unidadFlotillaSchema = new mongoose.Schema({
    inciso: { type: String, required: true },
    vehiculo: { type: String, required: true },
    serie: { type: String, default: '' },
    motor: { type: String, default: '' },
    placas: { type: String, default: '' },
    modelo: { type: String, default: '' },
    primaNeta: { type: Number, default: 0 },
    primaNetaOriginal: { type: Number, min: 0, default: null },
    recargoPagoFraccionado: { type: Number, min: 0, default: 0 },
    primaTotal: { type: Number, default: 0 },
    otrosDescuentos: { type: Number, default: 0 },
    financiamiento: { type: Number, default: 0 },
    gastosExpedicion: { type: Number, default: 0 },
    iva: { type: Number, default: 0 },
    estado: { type: String, enum: ['activa', 'baja'], default: 'activa' },
    fechaAlta: { type: Date, default: Date.now },
    fechaBaja: { type: Date, default: null }
});

// ==========================================
// ESQUEMA PRINCIPAL: POLIZA
// ==========================================
const polizaSchema = new mongoose.Schema({
    empresaId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Empresa',
        required: [true, 'El ID de empresa es obligatorio'],
        index: true
    },
    asesorId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Usuario',
        required: [true, 'El ID de asesor es obligatorio'],
        index: true
    },
    asesorNombre: {
        type: String,
        trim: true,
        default: 'General'
    },
    clienteId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Cliente',
        index: true
    },
    flotillaId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Flotilla',
        default: null,
        index: true
    },
    polizaAnteriorId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Poliza',
        default: null
    },
    yaRenovada: {
        type: Boolean,
        default: false
    },
    numeroPoliza: {
        type: String,
        required: [true, 'El número de póliza es obligatorio'],
        trim: true,
        index: true
    },
    // LEGACY/TRANSICIONAL: Mantener este campo temporalmente para compatibilidad con pólizas existentes
    // En el futuro, las pólizas deberían usar clienteId para referenciar al modelo Cliente
    cliente: {
        type: String,
        required: [true, 'El cliente es obligatorio'],
        trim: true
    },
    clienteEmail: {
        type: String,
        trim: true
    },
    clienteTelefono: {
        type: String,
        trim: true
    },
    numeroSerie: {
        type: String,
        trim: true,
        default: ''
    },
    descripcionVehiculo: {
        type: String,
        trim: true,
        default: ''
    },
    vehiculo: {
        type: String,
        trim: true,
        default: ''
    },
    placas: {
        type: String,
        trim: true,
        default: ''
    },
    motor: {
        type: String,
        trim: true,
        default: ''
    },
    tipoPago: {
        type: String,
        enum: ['anual', 'trimestral', 'semestral', 'mensual', 'contado'],
        default: 'anual'
    },
    conductoPago: {
        type: String,
        trim: true,
        default: ''
    },
    esCargoAutomatico: {
        type: Boolean,
        default: false
    },
    datosTarjeta: {
        type: String,
        trim: true,
        maxlength: 1024,
        default: '',
        select: false
    },
    duracionMeses: {
        type: Number,
        default: 12,
        min: [1, 'La duración debe ser de al menos un mes'],
        validate: {
            validator: Number.isInteger,
            message: 'La duración debe expresarse en meses enteros'
        }
    },
    tipoSeguro: {
        type: String,
        required: [true, 'El tipo de seguro es obligatorio'],
        enum: {
            values: ['Vehicular', 'Vida', 'Gastos Médicos', 'Daños'],
            message: '{VALUE} no es un tipo de seguro válido'
        }
    },
    tipoPoliza: {
        type: String,
        enum: ['Individual', 'Flotilla'],
        default: 'Individual'
    },
    aseguradora: {
        type: String,
        required: [true, 'La aseguradora es obligatoria'],
        trim: true
    },
    inciso: {
        type: String,
        default: '1',
        trim: true
    },
    paquete: {
        type: String,
        trim: true
    },
    fechas: {
        inicio: {
            type: Date,
            required: [true, 'La fecha de inicio es obligatoria']
        },
        vencimiento: {
            type: Date,
            required: [true, 'La fecha de vencimiento es obligatoria']
        }
    },
    primaTotal: {
        type: Number,
        required: [true, 'La prima total es obligatoria'],
        min: [0, 'La prima total debe ser mayor o igual a 0']
    },
    moneda: {
        type: String,
        enum: ['MXN', 'USD'],
        default: 'MXN'
    },
    primaNeta: {
        type: Number,
        default: 0
    },
    otrosServiciosContratados: {
        type: Number,
        default: 0,
        min: [0, 'Otros servicios deben ser mayores o iguales a 0']
    },
    gastosExpedicion: {
        type: Number,
        default: 0,
        min: [0, 'Los gastos de expedición deben ser mayores o iguales a 0']
    },
    recargoPagoFraccionado: {
        type: Number,
        default: 0,
        min: [0, 'El recargo por pago fraccionado debe ser mayor o igual a 0']
    },
    iva: {
        type: Number,
        default: 0,
        min: [0, 'El IVA debe ser mayor o igual a 0']
    },
    emisionEnPrimerPago: {
        type: Boolean,
        default: true
    },
    estado: {
        type: String,
        enum: {
            values: ['Activa', 'Por Vencer', 'Vencida', 'Cancelada', 'Renovada', 'PendienteRenovacion'],
            message: '{VALUE} no es un estado válido'
        },
        default: 'Activa'
    },
    // FASE 1: PERIODO DE GRACIA Y RENOVACION
    diasGracia: {
        type: Number,
        default: 30,
        min: [0, 'Los días de gracia deben ser mayores o iguales a 0'],
        comment: 'Días permitidos después del vencimiento antes de cancelar la póliza'
    },
    fechaLimiteRenovacion: {
        type: Date,
        default: null,
        comment: 'Fecha límite para renovar antes de la cancelación (vencimiento + diasGracia)'
    },
    documentoDriveId: {
        type: String,
        trim: true
    },
    documentosDrive: {
        type: [documentoDriveSchema],
        default: []
    },
    driveEmpresaFolderId: {
        type: String,
        trim: true
    },
    driveClienteFolderId: {
        type: String,
        trim: true
    },
    driveFlotillaFolderId: {
        type: String,
        trim: true,
        default: null
    },
    drivePolizaFolderId: {
        type: String,
        trim: true
    },
    driveSubcarpetas: {
        type: driveSubcarpetasSchema,
        default: () => ({})
    },
    // FASE 1: SOFT DELETE Y GESTIÓN DE PAGOS
    deletedAt: {
        type: Date,
        default: null
    },
    pagos: [{
        fechaPago: { type: Date },
        monto: { type: Number, required: true },
        reciboId: { type: mongoose.Schema.Types.ObjectId, default: null },
        estado: {
            type: String,
            enum: ['pagado', 'pendiente', 'atrasado'],
            default: 'pendiente'
        },
        montoOriginalRecibo: { type: Number, min: 0, default: null },
        montoOriginal: { type: Number, min: 0, default: null },
        ajuste: { type: Number, default: 0 },
        liquidadoConAjuste: { type: Boolean, default: false },
        diferenciaAjuste: { type: Number, default: 0 },
        notaAjuste: { type: String, trim: true, default: '' },
        metodoPago: { type: String },
        referenciaTransaccion: { type: String, trim: true, default: '' },
        notas: { type: String, trim: true, default: '' },
        reciboUrl: { type: String },
        comprobante: { type: String },
        comprobantes: { type: [{ type: String, trim: true }], default: [] },
        archivosComprobante: { type: [archivoComprobanteSchema], default: [] }
    }],
    proximoPago: {
        type: Date
    },
    // FASE 4: CAMPOS FINANCIEROS
    montoAbono: {
        type: Number,
        default: 0,
        min: [0, 'El monto de abono debe ser mayor o igual a 0']
    },
    primerPago: {
        type: Number,
        default: 0,
        min: [0, 'El primer pago debe ser mayor o igual a 0']
    },
    saldoRestante: {
        type: Number,
        default: 0,
        min: [0, 'El saldo restante debe ser mayor o igual a 0']
    },
    saldoPendiente: {
        type: Number,
        default: 0,
        min: [0, 'El saldo pendiente debe ser mayor o igual a 0']
    },
    diasAnticipacionAviso: {
        type: Number,
        default: 3,
        min: [0, 'Los días de anticipación deben ser mayor o igual a 0']
    },
    estadoPago: {
        type: String,
        enum: ['pendiente', 'al_corriente', 'pagado_completo'],
        default: 'pendiente'
    },
    // CAMPOS DE CONFIGURACIÓN DINÁMICA DE RECORDATORIOS
    recordatoriosPago: {
        type: [Number],
        default: [7, 3, 1, 0], // Días previos al vencimiento para enviar recordatorios
        validate: {
            validator: function(arr) {
                return arr.every(num => num >= 0);
            },
            message: 'Los días de recordatorio deben ser mayores o iguales a 0'
        }
    },
    recordatoriosPersonalizados: [{
        fechaProgramada: { type: Date, required: true },
        destinatario: { type: String, required: true, trim: true },
        asunto: { type: String, required: true, trim: true },
        mensaje: { type: String, required: true },
        recurrencia: { type: String, enum: ['ninguna', 'mensual', 'mensual_personalizado'], default: 'ninguna' },
        diaRecurrencia: { type: Number, min: 1, max: 31, default: null },
        diasRecurrencia: [{ type: Number, min: 1, max: 31 }],
        enviado: { type: Boolean, default: false },
        creadoPor: { type: mongoose.Schema.Types.ObjectId, ref: 'Usuario' },
        fechaCreacion: { type: Date, default: Date.now },
        plantillaId: { type: mongoose.Schema.Types.ObjectId, ref: 'PlantillaCorreo', default: null },
        procesandoHasta: { type: Date, default: null },
        origenRecurrenciaId: { type: mongoose.Schema.Types.ObjectId, default: null },
        proximaFechaRecurrencia: { type: Date, default: null }
    }],
    historialComentarios: [{
        texto: { type: String, required: true },
        fecha: { type: Date, default: Date.now },
        gestor: { type: mongoose.Schema.Types.ObjectId, ref: 'Usuario' },
        tipo: {
            type: String,
            enum: ['pago', 'nota', 'recordatorio', 'correo', 'sistema'],
            default: 'nota'
        }
    }],
    ultimaNotificacionPago: {
        type: Date,
        default: null
    },
    historialNotificaciones: [{
        fecha: {
            type: Date,
            default: Date.now
        },
        tipo: {
            type: String,
            enum: ['vencimiento_poliza', 'pago_pendiente', 'recordatorio_manual'],
            required: true
        },
        canal: {
            type: String,
            enum: ['email', 'whatsapp', 'sms'],
            required: true
        },
        mensaje: {
            type: String,
            required: true
        },
        estado: {
            type: String,
            enum: ['enviada', 'fallida'],
            default: 'enviada'
        },
        diasRestantes: {
            type: Number,
            default: 0
        },
        enviadoManualmente: {
            type: Boolean,
            default: false
        }
    }],
    // Cobranza Diaria: Marcar como resuelta
    cobranzaResuelta: {
        type: Boolean,
        default: false
    },
    fechaResolucionCobranza: {
        type: Date,
        default: null
    },
    // Enlace de pago personalizado
    enlacePago: {
        type: String,
        trim: true,
        default: null
    },
    // FASE 1: SUBDOCUMENTOS (NUEVOS - COMPATIBLES CON PAGOS[] EXISTENTE)
    recibos: {
        type: [reciboSchema],
        default: [],
        comment: 'Array de recibos estructurados (FASE 1 - nuevo, coexiste con pagos[])'
    },
    unidadesFlotilla: {
        type: [unidadFlotillaSchema],
        default: []
    },
    cantidadUnidadesActivas: {
        type: Number,
        default: 0,
        min: 0
    },
    endosos: {
        type: [reciboSchema],
        default: [],
        comment: 'Recibos adicionales creados por endosos, separados del calendario base'
    },
    renovaciones: {
        type: [renovacionSchema],
        default: [],
        comment: 'Array de historial de renovaciones anuales (FASE 1 - nuevo)'
    }
}, {
    timestamps: true,
    toJSON: {
        transform(_documento, resultado) {
            if (Object.prototype.hasOwnProperty.call(resultado, 'datosTarjeta')) {
                // La serialización JSON ordinaria oculta la referencia cifrada; su consulta requiere el endpoint autorizado.
                resultado.tieneDatosTarjeta = Boolean(resultado.datosTarjeta);
                delete resultado.datosTarjeta;
            }
            return resultado;
        }
    }
});

// Índice compuesto para búsquedas multi-tenant
polizaSchema.index({ empresaId: 1, numeroPoliza: 1 }, { partialFilterExpression: { deletedAt: null } });
polizaSchema.index({ empresaId: 1, estado: 1 });
polizaSchema.index({ empresaId: 1, fechas: 1 });
polizaSchema.index({ empresaId: 1, deletedAt: 1 });
// Índices optimizados para cobranza diaria
polizaSchema.index({ empresaId: 1, 'fechas.vencimiento': 1 }, { partialFilterExpression: { deletedAt: null } });
polizaSchema.index({ empresaId: 1, estado: 1, 'fechas.vencimiento': 1 });
polizaSchema.index({ estado: 1, 'fechas.vencimiento': 1 }, { partialFilterExpression: { deletedAt: null } });
polizaSchema.index({ empresaId: 1, aseguradora: 1 });
polizaSchema.index({ empresaId: 1, proximoPago: 1 }, { partialFilterExpression: { deletedAt: null } });
// FASE 1: Índices para nuevos campos
polizaSchema.index({ empresaId: 1, fechaLimiteRenovacion: 1 }, { partialFilterExpression: { deletedAt: null } });
polizaSchema.index({ empresaId: 1, estado: 1, 'recibos.estadoRecibo': 1 }, { partialFilterExpression: { deletedAt: null } });

// Middleware pre-save para limitar el tamaño de historialNotificaciones
polizaSchema.pre('save', function(next) {
    const mesesPorTipo = { mensual: 1, trimestral: 3, semestral: 6, anual: 12 };
    const intervaloMeses = mesesPorTipo[String(this.tipoPago || 'anual').toLowerCase()] || 12;
    const duracionMeses = Number(this.duracionMeses) || 12;
    const cantidadEsperada = Math.ceil(duracionMeses / intervaloMeses);
    if (this.recibos && this.recibos.length > cantidadEsperada) {
        const recibosPagados = this.recibos.filter(recibo =>
            String(recibo.estadoRecibo || recibo.estado || '').toLowerCase() === 'pagado'
        );
        const recibosRestantes = this.recibos.filter(recibo =>
            String(recibo.estadoRecibo || recibo.estado || '').toLowerCase() !== 'pagado'
        );
        const cupoRestante = Math.max(0, cantidadEsperada - recibosPagados.length);
        this.recibos = [
            ...recibosPagados.map(recibo => recibo.toObject()),
            ...recibosRestantes.slice(0, cupoRestante).map(recibo => recibo.toObject())
        ];
    }

    if (this.historialNotificaciones && this.historialNotificaciones.length > 50) {
        this.historialNotificaciones = this.historialNotificaciones.slice(-50);
    }
    next();
});

module.exports = mongoose.model('Poliza', polizaSchema);
