const mongoose = require('mongoose');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const Poliza = require('../models/Poliza');
const Usuario = require('../models/Usuario');
const Cliente = require('../models/Cliente');
const Empresa = require('../models/Empresa');
const Configuracion = require('../models/Configuracion');
const Flotilla = require('../models/Flotilla');
const PlantillaCorreo = require('../models/PlantillaCorreo');
const ExcelJS = require('exceljs');
const PDFDocument = require('pdfkit');
const financialCalculator = require('../services/financialCalculator');
const pdfPolizaExtractor = require('../services/pdfPolizaExtractor');
const notificationService = require('../services/notificationService');
const comprobanteStorageService = require('../services/comprobanteStorageService');
const pdfMovimientoService = require('../services/pdfMovimientoService');
const { saveSentCopy } = require('./bandejaEntradaController');
const cryptoHelper = require('../utils/cryptoHelper');
const {
    sanitizarCuerpoCorreo
} = require('../services/plantillaCorreoService');
const DIAS_GRACIA_RECIBO_MS = 30 * 24 * 60 * 60 * 1000;
const REFERENCIA_TARJETA_MASCARADA = '••••••••';

function obtenerNombreUsuarioRegistro(usuario) {
    return String(usuario?.nombre || usuario?.username || usuario?.name || '').trim()
        || 'Usuario del sistema';
}

async function buscarFlotillaDeCliente({ flotillaId, empresaId, clienteId, tipoPoliza }) {
    if (!flotillaId) return null;
    if (tipoPoliza !== 'Flotilla') {
        throw Object.assign(new Error('Solo las pólizas de flotilla pueden vincularse a una flotilla.'), { statusCode: 400 });
    }
    if (!mongoose.Types.ObjectId.isValid(flotillaId)) {
        throw Object.assign(new Error('El identificador de flotilla no es válido.'), { statusCode: 400 });
    }
    const flotilla = await Flotilla.findOne({
        _id: flotillaId,
        empresaId,
        clienteId,
        deletedAt: null
    }).select('nombre driveFolderId');
    if (!flotilla) {
        throw Object.assign(new Error('La flotilla no pertenece al cliente y empresa de la póliza.'), { statusCode: 400 });
    }
    return flotilla;
}

function normalizarNombreArchivoDrive(nombre, fallback) {
    const seguro = String(nombre || fallback)
        .replace(/[\\/\r\n"]/g, '_')
        .replace(/[<>:*?|]/g, '_')
        .trim()
        .slice(0, 180);
    return seguro.toLowerCase().endsWith('.pdf') ? seguro : `${seguro}.pdf`;
}

const leerFilasExcel = async (buffer, nombreArchivo, mimetype) => {
    const extension = path.extname(nombreArchivo || '').toLowerCase();
    const errorArchivo = message => Object.assign(new Error(message), { statusCode: 415 });
    if (!['.xlsx', '.xls', '.csv'].includes(extension)) {
        throw errorArchivo('El archivo debe ser .xlsx o .csv.');
    }
    if (extension === '.xls') {
        throw errorArchivo('Los archivos .xls heredados no son compatibles; guarda el archivo como .xlsx o .csv.');
    }
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        throw errorArchivo('El archivo está vacío o no es válido.');
    }
    if (extension === '.xlsx' && (buffer[0] !== 0x50 || buffer[1] !== 0x4b)) {
        throw errorArchivo('El contenido no corresponde a un archivo .xlsx válido.');
    }
    if (extension === '.csv' && buffer.includes(0)) {
        throw errorArchivo('El contenido no corresponde a un archivo CSV de texto válido.');
    }
    const tiposExcel = new Set([
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'application/octet-stream'
    ]);
    const tiposCsv = new Set([
        'text/csv',
        'application/csv',
        'text/plain',
        'application/vnd.ms-excel',
        'application/octet-stream'
    ]);
    if (extension === '.xlsx' && !tiposExcel.has(mimetype)) {
        throw errorArchivo('El tipo MIME no corresponde a un archivo .xlsx.');
    }
    if (extension === '.csv' && !tiposCsv.has(mimetype)) {
        throw errorArchivo('El tipo MIME no corresponde a un archivo CSV.');
    }

    const workbook = new ExcelJS.Workbook();
    try {
        if (extension === '.xlsx') {
            await workbook.xlsx.load(buffer);
        } else {
            await workbook.csv.read(Readable.from([buffer.toString('utf8')]));
        }
    } catch (error) {
        throw Object.assign(new Error('No se pudo leer el archivo; revisa que el formato coincida con su extensión.'), { statusCode: 400 });
    }
    const sheet = workbook.worksheets[0];
    if (!sheet) throw new Error('El archivo no contiene hojas de cálculo.');

    const filas = [];
    sheet.eachRow({ includeEmpty: true }, row => {
        const values = [];
        for (let column = 1; column <= row.cellCount; column += 1) {
            let value = row.getCell(column).value;
            if (value && typeof value === 'object' && !(value instanceof Date)) {
                if (Object.prototype.hasOwnProperty.call(value, 'result')) value = value.result;
                else if (Array.isArray(value.richText)) value = value.richText.map(part => part.text).join('');
                else if (typeof value.text === 'string') value = value.text;
            }
            values[column - 1] = value == null ? '' : value;
        }
        filas[row.number - 1] = values;
    });
    return filas;
};

const convertirNumeroSerialExcel = value => {
    if (!Number.isFinite(value)) return null;
    const serialDate = new Date(Date.UTC(1899, 11, 30) + value * 24 * 60 * 60 * 1000);
    if (Number.isNaN(serialDate.getTime())) return null;
    return new Date(
        serialDate.getUTCFullYear(),
        serialDate.getUTCMonth(),
        serialDate.getUTCDate(),
        serialDate.getUTCHours(),
        serialDate.getUTCMinutes(),
        serialDate.getUTCSeconds()
    );
};

function obtenerFechaFinGraciaRecibo(recibo, fechaVencimientoFallback = null) {
    const fechaVencimiento = recibo?.fechaVencimientoRecibo
        || recibo?.fechaVencimiento
        || fechaVencimientoFallback;
    const fechaBase = fechaVencimiento ? new Date(fechaVencimiento) : null;
    if (/^END(?:-|$)/i.test(String(recibo?.numeroRecibo || ''))) {
        return fechaBase && !Number.isNaN(fechaBase.getTime()) ? fechaBase : null;
    }

    const fechaFinExistente = recibo?.fechaFinGraciaRecibo
        ? new Date(recibo.fechaFinGraciaRecibo)
        : null;
    if (fechaFinExistente && !Number.isNaN(fechaFinExistente.getTime())) return fechaFinExistente;

    return fechaBase && !Number.isNaN(fechaBase.getTime())
        ? new Date(fechaBase.getTime() + DIAS_GRACIA_RECIBO_MS)
        : null;
}

const ESTADOS_POLIZA_VALIDOS = [
    'Activa',
    'Por Vencer',
    'Vencida',
    'Cancelada',
    'Renovada',
    'PendienteRenovacion'
];

function validarCamposCargoAutomatico(body = {}) {
    const campos = {};
    const tieneFlag = Object.prototype.hasOwnProperty.call(body, 'esCargoAutomatico');
    const tieneDatosTarjeta = Object.prototype.hasOwnProperty.call(body, 'datosTarjeta');
    if (tieneFlag && typeof body.esCargoAutomatico !== 'boolean') {
        return { error: 'El indicador de cargo automático debe ser booleano.' };
    }
    if (tieneDatosTarjeta && typeof body.datosTarjeta !== 'string') {
        return { error: 'Los datos de tarjeta deben ser texto.' };
    }
    if (tieneDatosTarjeta) {
        const datosTarjeta = body.datosTarjeta.trim();
        const contieneCodigoSeguridad = /(?:\b(?:cvv|cvc|código de seguridad|codigo de seguridad)\b\s*[:#-]?\s*\d{3,4}\b|\b\d{3,4}\s*(?:cvv|cvc)\b)/i
            .test(datosTarjeta);
        if (datosTarjeta.length > 120 || contieneCodigoSeguridad) {
            return { error: 'No guardes el CVV/CVC ni excedas 120 caracteres en los datos de tarjeta.' };
        }
        if (datosTarjeta !== REFERENCIA_TARJETA_MASCARADA) campos.datosTarjeta = datosTarjeta;
    }
    if (tieneFlag) campos.esCargoAutomatico = body.esCargoAutomatico;
    return { campos };
}

function cifrarReferenciaTarjeta(valor) {
    if (!valor) return '';
    return cryptoHelper.isEncrypted(valor) ? valor : cryptoHelper.encrypt(valor);
}

function bloquearRecordatorioCargoAutomatico(res, poliza) {
    if (poliza?.esCargoAutomatico !== true) return false;
    res.status(409).json({
        success: false,
        error: 'Esta póliza tiene cargo automático y no puede recibir recordatorios de pago.'
    });
    return true;
}

function escaparHtmlCorreo(valor) {
    return String(valor ?? '').replace(/[&<>"']/g, caracter => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    })[caracter]);
}

function formatearMontoPoliza(monto, moneda) {
    const monedaNormalizada = moneda === 'USD' ? 'USD' : 'MXN';
    const cantidad = new Intl.NumberFormat('es-MX', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
    }).format(Number(monto) || 0);
    return `${monedaNormalizada === 'USD' ? '' : '$'}${cantidad} ${monedaNormalizada}`;
}

function obtenerMontoRecibo(recibo, poliza) {
    if (recibo && Object.prototype.hasOwnProperty.call(recibo, 'montoRecibo')
        && recibo.montoRecibo !== null && recibo.montoRecibo !== undefined) {
        const montoRecibo = Number(recibo.montoRecibo);
        return Number.isFinite(montoRecibo) && montoRecibo >= 0 ? montoRecibo : 0;
    }

    const montosAlternativos = [
        recibo?.monto,
        poliza?.montoCalculado,
        poliza?.montoPagar,
        poliza?.primerPago,
        poliza?.montoAbono
    ];
    for (const montoAlternativo of montosAlternativos) {
        if (montoAlternativo === null || montoAlternativo === undefined || montoAlternativo === '') continue;
        const monto = Number(montoAlternativo);
        if (Number.isFinite(monto) && monto >= 0) return monto;
    }

    const primaTotal = Number(poliza?.primaTotal);
    if (!Number.isFinite(primaTotal) || primaTotal < 0) return 0;
    const cantidadRecibos = obtenerNumeroRecibosPorTipo(poliza?.tipoPago, poliza?.duracionMeses);
    return cantidadRecibos > 0 ? primaTotal / cantidadRecibos : primaTotal;
}

function obtenerMontoAlternativoRecibo(recibo, poliza) {
    const montoPrincipal = obtenerMontoRecibo(recibo, poliza);
    const montosAlternativos = [
        recibo?.monto,
        recibo?.montoCalculado,
        poliza?.montoCalculado
    ];
    return montosAlternativos
        .map(monto => monto === null || monto === undefined || monto === '' ? null : Number(monto))
        .find(monto => Number.isFinite(monto) && monto >= 0 && Math.abs(monto - montoPrincipal) > 0.01) ?? null;
}

function crearResumenCobranzaDashboard(polizas, fechaActual = new Date()) {
    const hoy = new Date(fechaActual);
    hoy.setHours(0, 0, 0, 0);
    const limiteGracia = new Date(hoy);
    limiteGracia.setDate(limiteGracia.getDate() + 7);
    const inicioMes = new Date(hoy.getFullYear(), hoy.getMonth(), 1);
    const finMes = new Date(hoy.getFullYear(), hoy.getMonth() + 1, 0);
    const crearIndicador = () => ({ recibos: 0, montoMXN: 0, montoUSD: 0 });
    const resumen = {
        totalPendiente: crearIndicador(),
        vencidos: crearIndicador(),
        gracia7Dias: crearIndicador(),
        mesActual: crearIndicador()
    };
    const sumar = (indicador, monto, moneda) => {
        indicador.recibos += 1;
        if (moneda === 'USD') indicador.montoUSD += monto;
        else indicador.montoMXN += monto;
    };
    const normalizarFecha = valor => {
        if (!valor) return null;
        const fecha = new Date(valor);
        if (Number.isNaN(fecha.getTime())) return null;
        fecha.setHours(0, 0, 0, 0);
        return fecha;
    };

    for (const poliza of polizas) {
        if (poliza.estado !== 'Activa' || poliza.estadoPago === 'pagado_completo') continue;
        const moneda = poliza.moneda === 'USD' ? 'USD' : 'MXN';
        const recibos = [
            ...(Array.isArray(poliza.recibos) ? poliza.recibos : []),
            ...(Array.isArray(poliza.endosos) ? poliza.endosos : [])
        ];
        const pendientes = recibos.length
            ? recibos.filter(recibo => ['pendiente', 'atrasado'].includes(
                String(recibo.estadoRecibo || recibo.estado || '').toLowerCase()
            ))
            : poliza.proximoPago
                ? [{
                    estadoRecibo: 'pendiente',
                    fechaVencimientoRecibo: poliza.proximoPago,
                    montoRecibo: Number(poliza.saldoRestante) > 0
                        ? Number(poliza.saldoRestante)
                        : undefined
                }]
                : [];

        for (const recibo of pendientes) {
            const monto = obtenerMontoRecibo(recibo, poliza);
            sumar(resumen.totalPendiente, monto, moneda);
            const vencimiento = normalizarFecha(
                recibo.fechaVencimientoRecibo || recibo.fechaVencimiento || poliza.proximoPago
            );
            const finGracia = normalizarFecha(obtenerFechaFinGraciaRecibo(recibo, poliza.proximoPago));
            if (vencimiento && vencimiento < hoy) sumar(resumen.vencidos, monto, moneda);
            if (finGracia && finGracia >= hoy && finGracia <= limiteGracia) {
                sumar(resumen.gracia7Dias, monto, moneda);
            }
            if (vencimiento && vencimiento >= hoy
                && vencimiento >= inicioMes && vencimiento <= finMes) {
                sumar(resumen.mesActual, monto, moneda);
            }
        }
    }

    for (const indicador of Object.values(resumen)) {
        indicador.montoMXN = financialCalculator.roundMoney(indicador.montoMXN);
        indicador.montoUSD = financialCalculator.roundMoney(indicador.montoUSD);
    }
    return resumen;
}

function construirCorreoCobranza({
    cliente,
    mensaje,
    numeroPoliza,
    aseguradora,
    monto,
    enlacePago,
    numeroRecibo,
    periodoCobertura,
    nombreEmpresa = 'M Asesores'
}) {
    let enlacePagoHtml = '';
    try {
        const urlPago = new URL(enlacePago);
        if (['http:', 'https:'].includes(urlPago.protocol)) {
            const urlSegura = escaparHtmlCorreo(urlPago.href);
            enlacePagoHtml = `
                <p style="margin:24px 0;text-align:center;">
                    <a href="${urlSegura}" style="display:inline-block;padding:13px 24px;border-radius:8px;background:#1769aa;color:#ffffff;text-decoration:none;font-weight:bold;">Realizar pago</a>
                </p>`;
        }
    } catch (error) {
        enlacePagoHtml = '';
    }

    const nombreEscapado = escaparHtmlCorreo(nombreEmpresa);
    const mensajeHtml = escaparHtmlCorreo(mensaje).replace(/\r?\n/g, '<br>');
    const filas = [
        ['Número de póliza', numeroPoliza],
        ...(numeroRecibo ? [['Número de recibo', numeroRecibo]] : []),
        ...(periodoCobertura ? [['Periodo de cobertura', periodoCobertura]] : []),
        ['Aseguradora', aseguradora],
        ['Monto a pagar', monto]
    ].map(([etiqueta, valor], indice) => `
        <tr style="background:${indice % 2 ? '#f8fafc' : '#ffffff'};">
            <td style="padding:12px 14px;border-bottom:1px solid #e8edf2;color:#536273;">${etiqueta}</td>
            <td style="padding:12px 14px;border-bottom:1px solid #e8edf2;text-align:right;font-weight:600;color:#1f2937;">${escaparHtmlCorreo(valor || 'N/A')}</td>
        </tr>`).join('');

    return `<!doctype html>
<html lang="es">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:24px 12px;background:#f1f4f8;font-family:Arial,Helvetica,sans-serif;color:#263445;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:620px;margin:0 auto;">
        <tr><td style="padding:0;">
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#ffffff;border:1px solid #e5eaf0;border-radius:14px;overflow:hidden;box-shadow:0 8px 24px rgba(31,45,61,.08);">
                <tr><td style="padding:26px 30px;background:#123b62;color:#ffffff;">
                    <div style="font-size:22px;font-weight:700;">${nombreEscapado}</div>
                    <div style="margin-top:6px;font-size:14px;color:#d8e7f5;">Aviso de pago de póliza</div>
                </td></tr>
                <tr><td style="padding:28px 30px;">
                    <p style="margin:0 0 16px;font-size:16px;line-height:1.6;">Estimado/a <strong>${escaparHtmlCorreo(cliente || 'cliente')}</strong>,</p>
                    <p style="margin:0 0 20px;font-size:15px;line-height:1.65;color:#536273;">${mensajeHtml || 'Le compartimos los detalles de su póliza y el pago correspondiente.'}</p>
                    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid #e8edf2;border-radius:8px;border-collapse:separate;border-spacing:0;overflow:hidden;font-size:14px;">
                        ${filas}
                    </table>
                    ${enlacePagoHtml}
                    <div style="margin-top:24px;padding:16px 18px;border-left:3px solid #9bb8d1;border-radius:4px;background:#f5f8fb;">
                        <div style="font-size:14px;font-weight:700;color:#34495e;">Métodos de pago</div>
                        <div style="margin-top:6px;font-size:13px;line-height:1.6;color:#657587;">Puede realizar su pago mediante transferencia bancaria. Solicite a su asesor los datos bancarios y métodos de pago disponibles.</div>
                    </div>
                </td></tr>
            </table>
        </td></tr>
    </table>
</body>
</html>`;
}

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

function normalizarFechaLocal(fecha) {
    if (!fecha) return null;
    if (typeof fecha === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(fecha)) {
        const [y, m, d] = fecha.split('-').map(Number);
        return new Date(y, m - 1, d, 12, 0, 0, 0);
    }
    const parsed = new Date(fecha);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function normalizarFechasPoliza(fechas) {
    if (!fechas) return fechas;
    return {
        inicio: normalizarFechaLocal(fechas.inicio),
        vencimiento: normalizarFechaLocal(fechas.vencimiento)
    };
}

function sumarMesesSeguro(fechaBaseStr, mesesASumar) {
    let fecha;
    if (fechaBaseStr instanceof Date) {
        fecha = new Date(fechaBaseStr);
    } else {
        fecha = normalizarFechaLocal(fechaBaseStr) || new Date(fechaBaseStr);
        if (Number.isNaN(fecha.getTime())) {
            fecha = new Date(`${String(fechaBaseStr)}T12:00:00`);
        }
    }

    const diaOriginal = fecha.getDate();
    fecha.setDate(1);
    fecha.setMonth(fecha.getMonth() + mesesASumar);
    const ultimoDia = new Date(fecha.getFullYear(), fecha.getMonth() + 1, 0).getDate();
    fecha.setDate(Math.min(diaOriginal, ultimoDia));
    return fecha;
}

function calcularProximoPago(fechaBase, tipoPago) {
    const proximoPago = new Date(fechaBase);
    switch (tipoPago) {
        case 'contado':
            return proximoPago;
        case 'mensual':
            proximoPago.setMonth(proximoPago.getMonth() + 1);
            break;
        case 'trimestral':
            proximoPago.setMonth(proximoPago.getMonth() + 3);
            break;
        case 'semestral':
            return sumarMesesSeguro(proximoPago, 6);
        case 'anual':
        default:
            proximoPago.setFullYear(proximoPago.getFullYear() + 1);
            break;
    }
    return proximoPago;
}

function obtenerDiasGraciaPoliza(poliza) {
    return Number(poliza?.diasGracia ?? 30);
}

const normalizarDuracionMeses = duracionMeses => {
    return financialCalculator.normalizarDuracionMeses(duracionMeses);
};

const obtenerIntervaloMeses = tipoPago => financialCalculator.obtenerIntervaloMeses(tipoPago);

const obtenerNumeroRecibosPorTipo = (tipoPago, duracionMeses = 12) => {
    return financialCalculator.obtenerNumeroRecibosPorTipo(tipoPago, duracionMeses);
};

const calcularPagosNetosDistribuidos = (primaNeta, numeroPagos) => {
    return financialCalculator.calcularPagosNetosDistribuidos(primaNeta, numeroPagos);
};

const calcularPagosNetosConAbonosManuales = ({
    primaNeta,
    otrosServiciosContratados,
    primaTotal,
    gastosExpedicion,
    recargos,
    montoAbono,
    primerPago,
    emisionEnPrimerPago,
    numeroPagos,
    montosRecibo
}) => {
    return financialCalculator.calcularPagosNetosConAbonosManuales({
        primaNeta,
        otrosServiciosContratados,
        primaTotal,
        gastosExpedicion,
        recargos,
        montoAbono,
        emisionEnPrimerPago,
        primerPago,
        numeroPagos,
        montosRecibo
    });
};

const generarMontosConEmisionEnPrimerPago = (primaTotal, primaNeta, otrosServiciosContratados, gastosExpedicion, cantidadRecibos) => {
    if (cantidadRecibos <= 0) return [];
    return financialCalculator.calcularMontosRecibos({
        primaTotal,
        primaNeta,
        otrosServiciosContratados,
        gastosExpedicion,
        emisionEnPrimerPago: true,
        numeroPagos: cantidadRecibos
    });
};

const distribuirMontoTotalPorRecibos = (montoTotal, cantidadRecibos) => {
    return financialCalculator.calcularMontosRecibos({
        primaTotal: montoTotal,
        numeroPagos: cantidadRecibos
    });
};

const calcularMontosRecibos = ({
    primaTotal,
    primaNeta,
    recargos,
    otrosServiciosContratados,
    gastosExpedicion,
    montoAbono,
    primerPago,
    emisionEnPrimerPago,
    numeroPagos
}) => {
    return financialCalculator.calcularMontosRecibos({
        primaTotal,
        primaNeta,
        recargos,
        otrosServiciosContratados,
        gastosExpedicion,
        montoAbono,
        primerPago,
        emisionEnPrimerPago,
        numeroPagos
    });
};

const validarImportesRecibos = (recibos, primaTotal) => {
    return financialCalculator.validarImportesRecibos(recibos, primaTotal);
};

function analizarImportesRecibosP1(recibos, primaTotal) {
    const primaTotalNumero = Number(primaTotal);
    const primaTotalCentavos = Number.isFinite(primaTotalNumero)
        ? Math.round(primaTotalNumero * 100)
        : 0;
    const detalleRecibos = (Array.isArray(recibos) ? recibos : []).map((recibo, indice) => {
        const monto = Number(recibo?.montoRecibo);
        return {
            numeroRecibo: recibo?.numeroRecibo || `Recibo ${indice + 1}`,
            montoRecibo: Number.isFinite(monto) ? Number(monto.toFixed(2)) : null,
            montoValido: Number.isFinite(monto) && monto >= 0,
            requiereRevision: Number.isFinite(monto) && monto >= 0 && monto <= 0.01
        };
    });
    const recibosInvalidos = detalleRecibos.filter(recibo => recibo.requiereRevision);
    const sumaCentavos = detalleRecibos.reduce((total, recibo) =>
        total + (recibo.montoValido ? Math.round(recibo.montoRecibo * 100) : 0), 0);
    const diferenciaCentavos = sumaCentavos - primaTotalCentavos;
    const tieneRecibos = detalleRecibos.length > 0;
    const requiereConfirmacion = tieneRecibos && (
        recibosInvalidos.length > 0
        || (primaTotalCentavos > 0 && Math.abs(diferenciaCentavos) > 500)
    );

    return {
        requiereConfirmacion,
        primaTotal: primaTotalCentavos / 100,
        sumaRecibos: sumaCentavos / 100,
        diferencia: diferenciaCentavos / 100,
        diferenciaAbsoluta: Math.abs(diferenciaCentavos) / 100,
        recibosInvalidos,
        recibos: detalleRecibos
    };
}

function validarImportesRecibosConConfirmacion(res, recibos, primaTotal, confirmado = false) {
    const analisis = analizarImportesRecibosP1(recibos, primaTotal);
    const montosNoValidos = analisis.recibos.filter(recibo => !recibo.montoValido);
    if (montosNoValidos.length) {
        res.status(400).json({
            success: false,
            code: 'RECIBOS_IMPORTES_INVALIDOS',
            error: 'Los montos de recibo deben ser números válidos mayores o iguales a cero.',
            analisis
        });
        return true;
    }

    if (analisis.requiereConfirmacion && confirmado !== true) {
        res.status(409).json({
            success: false,
            code: 'MONTOS_RECIBOS_INCOHERENTES',
            error: 'Confirma que deseas guardar recibos en cero o una diferencia mayor a $5.00 contra la prima total.',
            analisis
        });
        return true;
    }

    const errorImportes = validarImportesRecibos(recibos, primaTotal);
    if (errorImportes && !(analisis.requiereConfirmacion && confirmado === true)) {
        res.status(400).json({ success: false, error: errorImportes, analisis });
        return true;
    }
    return false;
}

const VALORES_IDENTIFICADOR_VEHICULO_GENERICO = new Set([
    'NA',
    'TRAMITE',
    'SINPLACAS',
    'SN'
]);

function normalizarIdentificadorVehiculo(valor) {
    const normalizado = String(valor ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '');
    return normalizado && !VALORES_IDENTIFICADOR_VEHICULO_GENERICO.has(normalizado)
        ? normalizado
        : '';
}

function crearRegexIdentificadorVehiculo(normalizado) {
    return new RegExp(`^[^A-Z0-9]*${normalizado.split('').join('[^A-Z0-9]*')}[^A-Z0-9]*$`, 'i');
}

function obtenerCoincidenciasIdentificadoresVehiculo(poliza, serie, placas) {
    const unidadesActivas = (poliza.unidadesFlotilla || [])
        .filter(unidad => unidad.estado === 'activa');
    const seriesExistentes = [
        poliza.numeroSerie,
        ...unidadesActivas.map(unidad => unidad.serie)
    ].map(normalizarIdentificadorVehiculo).filter(Boolean);
    const placasExistentes = [
        poliza.placas,
        ...unidadesActivas.map(unidad => unidad.placas)
    ].map(normalizarIdentificadorVehiculo).filter(Boolean);
    const coincidencias = [];
    if (serie && seriesExistentes.includes(serie)) coincidencias.push('Serie (VIN)');
    if (placas && placasExistentes.includes(placas)) coincidencias.push('Placas');
    return coincidencias;
}

function normalizarUnidadFlotilla(entrada, indice = 0) {
    const fila = indice + 1;
    if (!entrada || typeof entrada !== 'object' || Array.isArray(entrada)) {
        throw new Error(`La unidad de la fila ${fila} no es válida.`);
    }
    const inciso = typeof entrada.inciso === 'string' ? entrada.inciso.trim() : '';
    const vehiculo = typeof entrada.vehiculo === 'string' ? entrada.vehiculo.trim() : '';
    const serie = entrada.serie ?? '';
    const motor = entrada.motor ?? '';
    const placas = entrada.placas ?? '';
    const modelo = entrada.modelo ?? '';
    const primaNeta = entrada.primaNeta === '' || entrada.primaNeta == null
        ? 0
        : Number(entrada.primaNeta);
    const primaTotal = entrada.primaTotal === '' || entrada.primaTotal == null
        ? 0
        : Number(entrada.primaTotal);
    const recargoPagoFraccionado = entrada.recargoPagoFraccionado == null || entrada.recargoPagoFraccionado === ''
        ? 0
        : Number(entrada.recargoPagoFraccionado);
    const otrosDescuentos = entrada.otrosDescuentos == null || entrada.otrosDescuentos === ''
        ? 0
        : Number(entrada.otrosDescuentos);
    const financiamiento = entrada.financiamiento == null || entrada.financiamiento === ''
        ? 0
        : Number(entrada.financiamiento);
    const gastosExpedicion = entrada.gastosExpedicion == null || entrada.gastosExpedicion === ''
        ? 0
        : Number(entrada.gastosExpedicion);
    const iva = entrada.iva == null || entrada.iva === ''
        ? 0
        : Number(entrada.iva);
    if (!inciso || !vehiculo) {
        throw new Error(`La fila ${fila} requiere inciso y vehículo.`);
    }
    if ([serie, motor, placas, modelo].some(valor => typeof valor !== 'string')) {
        throw new Error(`Serie, motor, placas y modelo deben ser texto (fila ${fila}).`);
    }
    if (inciso.length > 50 || vehiculo.length > 200
        || serie.length > 100 || motor.length > 100 || placas.length > 30 || modelo.length > 50) {
        throw new Error(`Uno o más campos exceden su longitud permitida (fila ${fila}).`);
    }
    if (!Number.isFinite(primaNeta) || primaNeta < 0
        || !Number.isFinite(primaTotal) || primaTotal < 0
        || primaNeta > primaTotal
        || [recargoPagoFraccionado, otrosDescuentos, financiamiento, gastosExpedicion, iva]
            .some(importe => !Number.isFinite(importe) || importe < 0)) {
        throw new Error(`Las primas de la fila ${fila} no son válidas.`);
    }
    return {
        inciso,
        vehiculo,
        serie: serie.trim(),
        motor: motor.trim(),
        placas: placas.trim(),
        modelo: modelo.trim(),
        primaNeta: financialCalculator.roundMoney(primaNeta),
        recargoPagoFraccionado: financialCalculator.roundMoney(recargoPagoFraccionado),
        primaTotal: financialCalculator.roundMoney(primaTotal),
        otrosDescuentos: financialCalculator.roundMoney(otrosDescuentos),
        financiamiento: financialCalculator.roundMoney(financiamiento),
        gastosExpedicion: financialCalculator.roundMoney(gastosExpedicion),
        iva: financialCalculator.roundMoney(iva),
        estado: 'activa',
        fechaAlta: new Date(),
        fechaBaja: null
    };
}

function normalizarClaveInciso(inciso) {
    const valor = String(inciso || '').trim();
    if (/^\d+$/.test(valor)) return valor.replace(/^0+(?=\d)/, '');
    return valor.toLocaleLowerCase('es-MX');
}

function normalizarListaUnidadesFlotilla(entradas) {
    if (!Array.isArray(entradas)) {
        throw Object.assign(new Error('La lista de unidades de flotilla no es válida.'), { statusCode: 400 });
    }
    const incisos = new Set();
    return entradas.map((entrada, indice) => {
        const unidad = normalizarUnidadFlotilla(entrada, indice);
        const clave = normalizarClaveInciso(unidad.inciso);
        if (incisos.has(clave)) {
            throw Object.assign(
                new Error(`El inciso "${unidad.inciso}" está repetido en las unidades del PDF.`),
                { statusCode: 400 }
            );
        }
        incisos.add(clave);
        return unidad;
    });
}

function textoVehiculoRenovacionValido(valor) {
    const texto = typeof valor === 'string' ? valor.trim() : '';
    const clave = texto.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
    return texto && !/^(?:N\/?A|N\/?D|NO APLICA|NO DISPONIBLE|SIN DATOS?|DESCONOCID[OA]|UNKNOWN|NULL|UNDEFINED|0+|[-–—.]+)$/i.test(clave)
        ? texto
        : '';
}

function primerTextoVehiculoRenovacion(...valores) {
    return valores.map(textoVehiculoRenovacionValido).find(Boolean) || '';
}

function fusionarUnidadesRenovacion(unidadesNuevas, unidadesAnteriores = []) {
    const anteriores = unidadesAnteriores.map(unidad =>
        unidad?.toObject ? unidad.toObject() : { ...unidad }
    );
    return unidadesNuevas.map((unidad, indice) => {
        const clavesUnidad = [unidad?.serie, unidad?.placas, unidad?.inciso]
            .map(valor => textoVehiculoRenovacionValido(String(valor || '')).toUpperCase())
            .filter(Boolean);
        const anterior = anteriores.find(unidadAnterior =>
            [unidadAnterior.serie, unidadAnterior.placas, unidadAnterior.inciso]
                .some(valor => clavesUnidad.includes(textoVehiculoRenovacionValido(String(valor || '')).toUpperCase()))
        ) || (anteriores.length === unidadesNuevas.length ? anteriores[indice] : null) || {};
        return {
            ...anterior,
            ...unidad,
            vehiculo: primerTextoVehiculoRenovacion(unidad.vehiculo, anterior.vehiculo),
            serie: primerTextoVehiculoRenovacion(unidad.serie, anterior.serie),
            motor: primerTextoVehiculoRenovacion(unidad.motor, anterior.motor),
            placas: primerTextoVehiculoRenovacion(unidad.placas, anterior.placas),
            modelo: primerTextoVehiculoRenovacion(unidad.modelo, anterior.modelo)
        };
    });
}

function sumarPrimaUnidadesFlotilla(unidades, campo) {
    const centavos = (unidades || []).reduce((total, unidad) => {
        const importe = Number(unidad[campo]);
        return total + (Number.isFinite(importe) ? Math.round(importe * 100) : 0);
    }, 0);
    return centavos / 100;
}

function actualizarCantidadUnidadesActivas(poliza) {
    const cantidad = (poliza.unidadesFlotilla || [])
        .filter(unidad => unidad.estado === 'activa')
        .length;
    poliza.cantidadUnidadesActivas = cantidad;
    return cantidad;
}

function recalcularPrimaGlobalFlotilla(poliza, {
    recargoRate,
    primaTotalOverride,
    derechoDevengadoAdicional = 0,
    derechoEnSiguientePendiente = 0,
    confirmarCuadre = true
} = {}) {
    actualizarCantidadUnidadesActivas(poliza);
    const unidadesActivas = (poliza.unidadesFlotilla || [])
        .filter(unidad => unidad.estado === 'activa');
    const primaNeta = financialCalculator.roundMoney(sumarPrimaUnidadesFlotilla(unidadesActivas, 'primaNeta'));
    const rate = Number.isFinite(Number(recargoRate))
        ? Number(recargoRate)
        : (Number(poliza.primaNeta) > 0
            ? (Number(poliza.recargoPagoFraccionado) || 0) / Number(poliza.primaNeta)
            : 0);
    const tasaRecargoRedondeada = Math.round(Math.max(0, rate) * 10000) / 10000;
    const recargo = financialCalculator.roundMoney(primaNeta * tasaRecargoRedondeada);
    const recargoParaTotal = financialCalculator.roundMoney(primaNeta * Math.max(0, rate));
    const derechosDevengados = (poliza.endosos || []).reduce((total, endoso) => {
        const movimiento = endoso.movimientoUnidad;
        if (movimiento?.tipo !== 'Baja') return total;
        const derechoConservado = Number(movimiento.derechoConservado);
        return total + (derechoConservado > 0
            ? derechoConservado
            : movimiento.derechoDevengado === true
                ? Number(movimiento.derechoUnidad) || 0
                : 0);
    }, 0);
    const derecho = financialCalculator.roundMoney(
        sumarPrimaUnidadesFlotilla(unidadesActivas, 'gastosExpedicion')
        + derechosDevengados
        + derechoDevengadoAdicional
    );
    const primaDesglosada = financialCalculator.calcularDesglosePrima({
        primaNeta,
        recargo,
        derechoEmision: derecho,
        otrosServicios: poliza.otrosServiciosContratados || 0,
        ivaPct: 16
    });
    const totalConPrecisionRecargo = financialCalculator.calcularDesglosePrima({
        primaNeta,
        recargo: recargoParaTotal,
        derechoEmision: derecho,
        otrosServicios: poliza.otrosServiciosContratados || 0,
        ivaPct: 16
    });
    const recibosBase = poliza.recibos || [];
    const sumaPagada = financialCalculator.roundMoney(recibosBase.reduce((total, recibo) => {
        const estado = String(recibo.estadoRecibo || recibo.estado || '').toLowerCase();
        return total + (esReciboPagado(recibo)
            ? Number(recibo.montoPagado ?? recibo.montoRecibo) || 0
            : ['pendiente', 'atrasado'].includes(estado)
                ? Number(recibo.montoPagado) || 0
                : 0);
    }, 0));
    const primaTotal = financialCalculator.roundMoney(
        primaTotalOverride === undefined ? totalConPrecisionRecargo.total : primaTotalOverride
    );
    if (confirmarCuadre && sumaPagada - primaTotal > 0.01) {
        const diferencia = financialCalculator.roundMoney(sumaPagada - primaTotal);
        const error = new Error(
            `El ajuste dejaría la prima total por debajo de lo ya pagado; diferencia exacta: $${diferencia.toFixed(2)}.`
        );
        error.statusCode = 409;
        throw error;
    }

    poliza.primaNeta = primaNeta;
    poliza.recargoPagoFraccionado = recargo;
    poliza.gastosExpedicion = derecho;
    poliza.iva = primaDesglosada.iva;
    poliza.primaTotal = primaTotal;
    poliza.recibos = regenerarRecibosPendientes({
        recibosActuales: recibosBase,
        primaTotal: poliza.primaTotal,
        fechaInicio: poliza.fechas?.inicio,
        tipoPago: poliza.tipoPago,
        duracionMeses: poliza.duracionMeses || 12,
        primerPago: 0,
        montoAbono: 0,
        primaNeta: poliza.primaNeta,
        recargos: poliza.recargoPagoFraccionado,
        derechoEnSiguientePendiente,
        otrosServiciosContratados: poliza.otrosServiciosContratados || 0,
        gastosExpedicion: poliza.gastosExpedicion || 0,
        emisionEnPrimerPago: poliza.emisionEnPrimerPago !== false
    });

    const sumaRecibos = financialCalculator.roundMoney(poliza.recibos.reduce(
        (total, recibo) => total + (esReciboPagado(recibo)
            || ['pendiente', 'atrasado'].includes(String(recibo.estadoRecibo || '').toLowerCase())
            ? Number(recibo.liquidadoConAjuste === true
                ? (recibo.montoOriginal ?? recibo.montoOriginalRecibo ?? recibo.montoRecibo)
                : recibo.montoRecibo) || 0
            : 0),
        0
    ));
    const diferenciaCuadre = financialCalculator.roundMoney(primaTotal - sumaRecibos);
    if (confirmarCuadre && Math.abs(diferenciaCuadre) > 0.01) {
        const error = new Error(
            `Los recibos no cuadran con la prima total; diferencia exacta: $${diferenciaCuadre.toFixed(2)}.`
        );
        error.statusCode = 409;
        throw error;
    }
    const primerRecibo = poliza.recibos.find(recibo => /^REC-1$/i.test(String(recibo.numeroRecibo || '')));
    const recibosSubsecuentes = poliza.recibos.filter(recibo =>
        /^REC-(?!1$)\d+$/i.test(String(recibo.numeroRecibo || ''))
    );
    if (primerRecibo && !esReciboPagado(primerRecibo)) {
        poliza.primerPago = Number(primerRecibo.montoRecibo) || 0;
    }
    const subsecuentePendiente = recibosSubsecuentes.find(recibo =>
        ['pendiente', 'atrasado'].includes(String(recibo.estadoRecibo || '').toLowerCase())
    );
    if (subsecuentePendiente) poliza.montoAbono = Number(subsecuentePendiente.montoRecibo) || 0;
    const pendientes = [...poliza.recibos, ...(poliza.endosos || [])].filter(recibo =>
        ['pendiente', 'atrasado'].includes(String(recibo.estadoRecibo || '').toLowerCase())
    );
    const hayPagos = [...poliza.recibos, ...(poliza.endosos || [])].some(recibo =>
        esReciboPagado(recibo) || Number(recibo.montoPagado) > 0
    );
    poliza.saldoRestante = financialCalculator.roundMoney(pendientes.reduce(
        (total, recibo) => total + Math.max(
            0,
            (Number(recibo.montoRecibo) || 0) - (Number(recibo.montoPagado) || 0)
        ),
        0
    ));
    poliza.saldoPendiente = financialCalculator.roundMoney(Math.max(0, primaTotal - sumaPagada));
    if ([...poliza.recibos, ...(poliza.endosos || [])].some(recibo =>
        recibo.liquidadoConAjuste === true
    )) {
        poliza.saldoPendiente = poliza.saldoRestante;
    }
    poliza.estadoPago = pendientes.length === 0
        ? 'pagado_completo'
        : hayPagos ? 'al_corriente' : 'pendiente';
    poliza.proximoPago = pendientes
        .map(recibo => recibo.fechaVencimientoRecibo)
        .filter(Boolean)
        .sort((a, b) => new Date(a) - new Date(b))[0] || null;
}

function getTasaRecargoPoliza(poliza) {
    const neta = Number(poliza.primaNeta) || 0;
    return neta > 0 ? Math.max(0, (Number(poliza.recargoPagoFraccionado) || 0) / neta) : 0;
}

function prepararDerechoUnidadesFlotilla(poliza, { nuevaUnidad } = {}) {
    const activas = (poliza.unidadesFlotilla || []).filter(unidad => unidad.estado === 'activa');
    const derechoActual = Number(poliza.gastosExpedicion) || 0;
    const unidadesConDerecho = activas.filter(unidad => Number(unidad.gastosExpedicion) > 0);
    const derechoPorUnidad = unidadesConDerecho.length
        ? sumarPrimaUnidadesFlotilla(unidadesConDerecho, 'gastosExpedicion') / unidadesConDerecho.length
        : activas.length > 0 ? derechoActual / activas.length : derechoActual;
    activas.forEach(unidad => {
        if (!(Number(unidad.gastosExpedicion) > 0)) unidad.gastosExpedicion = derechoPorUnidad;
    });
    if (nuevaUnidad && !(Number(nuevaUnidad.gastosExpedicion) >= 0)) {
        nuevaUnidad.gastosExpedicion = derechoPorUnidad;
    }
    return financialCalculator.roundMoney(derechoPorUnidad);
}

function obtenerFraccionPendientePoliza(poliza) {
    const total = obtenerNumeroRecibosPorTipo(poliza.tipoPago, poliza.duracionMeses || 12);
    const recibos = poliza.recibos || [];
    if (!recibos.length) return 1;
    const pendientes = recibos.filter(recibo =>
        ['pendiente', 'atrasado'].includes(String(recibo.estadoRecibo || recibo.estado || '').toLowerCase())
    ).length;
    return total > 0 ? Math.min(1, pendientes / total) : 1;
}

function obtenerFraccionVigenciaRestante(poliza, fechaEfecto = new Date()) {
    const inicio = normalizarFechaLocal(poliza.fechas?.inicio);
    const fin = normalizarFechaLocal(poliza.fechas?.vencimiento);
    if (!inicio || !fin || fin <= inicio) return obtenerFraccionPendientePoliza(poliza);
    const fechaBase = new Date(fechaEfecto);
    fechaBase.setHours(12, 0, 0, 0);
    const ahora = fechaBase.getTime();
    return Math.max(0, Math.min(1, (fin.getTime() - ahora) / (fin.getTime() - inicio.getTime())));
}

function obtenerFraccionVigenciaPorDias(poliza, fechaEfecto) {
    const inicio = normalizarFechaLocal(poliza.fechas?.inicio);
    const fin = normalizarFechaLocal(poliza.fechas?.vencimiento);
    const fechaBase = normalizarFechaLocal(fechaEfecto);
    if (!inicio || !fin || !fechaBase || fin <= inicio) return null;
    const diaUTC = fecha => Date.UTC(fecha.getUTCFullYear(), fecha.getUTCMonth(), fecha.getUTCDate());
    const inicioUTC = diaUTC(inicio);
    const finUTC = diaUTC(fin);
    const efectoUTC = diaUTC(fechaBase);
    return Math.max(0, Math.min(1, (finUTC - efectoUTC) / (finUTC - inicioUTC)));
}

function obtenerIndiceSiguienteReciboPendiente(poliza) {
    return (poliza.recibos || []).findIndex(recibo =>
        ['pendiente', 'atrasado'].includes(String(recibo.estadoRecibo || recibo.estado || '').toLowerCase())
    );
}

function calcularAjusteMovimientoFlotilla(poliza, {
    tipo,
    unidad,
    tasaRecargo,
    derechoPorUnidad,
    montoEndosoManual
}) {
    const factorPendiente = obtenerFraccionPendientePoliza(poliza);
    const hayPagos = (poliza.recibos || []).some(recibo =>
        esReciboPagado(recibo) || Number(recibo.montoPagado) > 0
    );
    const factorPrima = tipo === 'Alta'
        ? obtenerFraccionVigenciaRestante(poliza)
        : hayPagos ? factorPendiente : 1;
    const primaNeta = Number(unidad.primaNeta) || 0;
    const primaNetaProrrateada = tipo === 'Alta'
        ? financialCalculator.roundMoney(primaNeta)
        : financialCalculator.roundMoney(primaNeta * factorPrima);
    const recargo = financialCalculator.roundMoney(primaNetaProrrateada * tasaRecargo);
    const modoPrimerPago = poliza.emisionEnPrimerPago !== false;
    const hayPrimerReciboPagado = (poliza.recibos || []).some(recibo =>
        /^REC-1$/i.test(String(recibo.numeroRecibo || '')) && esReciboPagado(recibo)
    );
    const derechoPendiente = modoPrimerPago
        ? (tipo === 'Alta' || !hayPrimerReciboPagado ? derechoPorUnidad : 0)
        : tipo === 'Alta'
            ? derechoPorUnidad
            : financialCalculator.roundMoney(derechoPorUnidad * factorPendiente);
    const desglose = financialCalculator.calcularDesglosePrima({
        primaNeta: primaNetaProrrateada,
        recargo,
        derechoEmision: derechoPendiente,
        ivaPct: 16
    });
    return {
        primaNeta: desglose.primaNeta,
        derecho: derechoPendiente,
        monto: tipo === 'Alta' && Number.isFinite(Number(unidad.primaTotal))
            ? financialCalculator.roundMoney(Number(unidad.primaTotal))
            : tipo === 'Baja' && montoEndosoManual !== undefined
                ? financialCalculator.roundMoney(Number(montoEndosoManual))
                : desglose.total,
        factorPendiente
    };
}

function redistribuirRecibosPendientesMovimiento(poliza, {
    tipo,
    derechoUnidadNueva = 0
} = {}) {
    const recibos = poliza.recibos || [];
    const recibosPlan = recibos.filter(recibo =>
        /^REC-\d+$/i.test(String(recibo.numeroRecibo || ''))
    );
    const pagados = recibosPlan.filter(esReciboPagado);
    if (!pagados.length) return;

    const pendientes = recibosPlan.filter(recibo =>
        ['pendiente', 'atrasado'].includes(String(recibo.estadoRecibo || '').toLowerCase())
    ).sort((a, b) => {
        const numeroA = Number(String(a.numeroRecibo || '').match(/\d+/)?.[0]) || 0;
        const numeroB = Number(String(b.numeroRecibo || '').match(/\d+/)?.[0]) || 0;
        return numeroA - numeroB;
    });
    const totalPagado = financialCalculator.roundMoney(pagados.reduce(
        (total, recibo) => total + (Number(recibo.montoRecibo) || 0),
        0
    ));
    const saldoPendiente = financialCalculator.roundMoney(
        Number(poliza.primaTotal) - totalPagado
    );
    if (saldoPendiente < -0.01) {
        throw Object.assign(
            new Error(`El total pagado excede la prima vigente por $${Math.abs(saldoPendiente).toFixed(2)}.`),
            { statusCode: 409 }
        );
    }
    if (!pendientes.length) {
        if (Math.abs(saldoPendiente) > 0.02) {
            throw Object.assign(
                new Error(`No hay recibos pendientes para distribuir el saldo de $${saldoPendiente.toFixed(2)}.`),
                { statusCode: 409 }
            );
        }
        poliza.saldoPendiente = Math.max(0, saldoPendiente);
        return;
    }

    const derechoConIVA = tipo === 'Alta' && poliza.emisionEnPrimerPago !== false
        ? financialCalculator.roundMoney((Number(derechoUnidadNueva) || 0) * 1.16)
        : 0;
    const saldoBase = financialCalculator.roundMoney(saldoPendiente - derechoConIVA);
    if (saldoBase < -0.01) {
        throw Object.assign(
            new Error('El saldo pendiente no alcanza para cobrar el derecho de la unidad agregada.'),
            { statusCode: 409 }
        );
    }
    const cuotaBase = financialCalculator.roundMoney(Math.max(0, saldoBase) / pendientes.length);
    pendientes.forEach(recibo => {
        recibo.montoEsperado = undefined;
        recibo.montoRecibo = cuotaBase;
    });

    if (derechoConIVA > 0) {
        const siguiente = pendientes[0];
        siguiente.montoRecibo = financialCalculator.roundMoney(cuotaBase + derechoConIVA);
        siguiente.montoEsperado = siguiente.montoRecibo;
    }
    const diferenciaFinal = financialCalculator.roundMoney(
        saldoPendiente - pendientes.reduce((total, recibo) => total + (Number(recibo.montoRecibo) || 0), 0)
    );
    if (Math.abs(diferenciaFinal) > 0.10) {
        throw Object.assign(
            new Error(`El ajuste de redondeo de los recibos excede $0.10: $${diferenciaFinal.toFixed(2)}.`),
            { statusCode: 409 }
        );
    }
    const ultimo = pendientes[pendientes.length - 1];
    ultimo.montoRecibo = financialCalculator.roundMoney(
        Number(ultimo.montoRecibo) + diferenciaFinal
    );
    if (derechoConIVA > 0 && ultimo === pendientes[0]) {
        ultimo.montoEsperado = ultimo.montoRecibo;
    }

    poliza.montoAbono = cuotaBase;
    const reciboUno = recibosPlan.find(recibo => /^REC-1$/i.test(String(recibo.numeroRecibo || '')));
    if (reciboUno && !esReciboPagado(reciboUno)) {
        poliza.primerPago = Number(reciboUno.montoRecibo) || 0;
    }
    poliza.saldoPendiente = saldoPendiente;

    const sumaPagados = pagados.reduce((total, recibo) => total + (Number(recibo.montoRecibo) || 0), 0);
    const sumaPendientes = pendientes.reduce((total, recibo) => total + (Number(recibo.montoRecibo) || 0), 0);
    const diferenciaCuadre = financialCalculator.roundMoney(
        sumaPagados + sumaPendientes - Number(poliza.primaTotal)
    );
    if (Math.abs(diferenciaCuadre) > 0.02) {
        throw Object.assign(
            new Error(`Los recibos no cuadran con la prima total; diferencia exacta: $${diferenciaCuadre.toFixed(2)}.`),
            { statusCode: 409 }
        );
    }
    const reciboEspecial = derechoConIVA > 0 ? pendientes[0] : null;
    const importeBase = cuotaBase;
    const fueraDeRango = pendientes.find(recibo =>
        recibo !== reciboEspecial
        && Math.abs((Number(recibo.montoRecibo) || 0) - importeBase) > 1
    );
    if (fueraDeRango) {
        throw Object.assign(
            new Error(`El recibo ${fueraDeRango.numeroRecibo} difiere más de $1.00 de la cuota vigente.`),
            { statusCode: 409 }
        );
    }
    poliza.markModified?.('recibos');
}

function contarRecibosPagados(poliza) {
    return (poliza.recibos || []).filter(recibo =>
        /^REC-\d+$/i.test(String(recibo.numeroRecibo || '')) && esReciboPagado(recibo)
    ).length;
}

function obtenerDerechoDevengadoEnBaja(poliza, unidad) {
    const derecho = Number(unidad?.gastosExpedicion) || 0;
    if (poliza.emisionEnPrimerPago !== false) {
        return (poliza.recibos || []).some(recibo =>
            /^REC-1$/i.test(String(recibo.numeroRecibo || '')) && esReciboPagado(recibo)
        ) ? derecho : 0;
    }
    return financialCalculator.roundMoney(derecho * (1 - obtenerFraccionPendientePoliza(poliza)));
}

function agregarRegistroMovimientoFlotilla(poliza, {
    tipo,
    unidad,
    fechaEfecto,
    ajuste,
    primaTotalAntes,
    primaTotalDespues,
    derechoDevengado = false,
    derechoConservado = 0,
    motivo = '',
    folioAseguradora = '',
    notas = '',
    registradoPor = null,
    registradoPorNombre = ''
}) {
    const endososPrevios = [
        ...(poliza.endosos || []),
        ...(poliza.recibos || []).filter(recibo => /^END(?:-|$)/i.test(String(recibo.numeroRecibo || '')))
    ];
    const numeroEndoso = endososPrevios.reduce((maximo, endoso) => {
        const numero = Number(String(endoso.numeroRecibo || '').match(/^END-(\d+)$/i)?.[1]);
        return Number.isInteger(numero) ? Math.max(maximo, numero) : maximo;
    }, 0) + 1;
    const periodo = `${tipo} unidad · Inciso ${unidad.inciso}`;
    poliza.endosos.push({
        numeroRecibo: `END-${numeroEndoso}`,
        periodoCobertura: periodo,
        montoRecibo: 0,
        montoPagoNeto: 0,
        fechaEmision: new Date(),
        fechaVencimientoRecibo: fechaEfecto,
        fechaFinGraciaRecibo: fechaEfecto,
        estadoRecibo: 'cancelado',
        folioAseguradora,
        motivo,
        notas,
        registradoPor,
        registradoPorNombre,
        movimientoUnidad: {
            tipo,
            inciso: unidad.inciso,
            vehiculo: unidad.vehiculo,
            placas: unidad.placas,
            serie: unidad.serie,
            motor: unidad.motor,
            modelo: unidad.modelo,
            fechaEfecto,
            primaNetaUnidad: Number(unidad.primaNetaOriginal ?? unidad.primaNeta) || 0,
            derechoUnidad: Number(unidad.gastosExpedicion) || 0,
            derechoDevengado,
            derechoConservado: financialCalculator.roundMoney(derechoConservado),
            montoAjuste: ajuste.monto,
            primaTotalAntes,
            primaTotalDespues,
            motivo,
            folioAseguradora,
            notas,
            registradoPor,
            registradoPorNombre
        }
    });
    poliza.historialComentarios = poliza.historialComentarios || [];
    poliza.historialComentarios.push({
        texto: `Endoso de ${tipo.toLowerCase()} de unidad ${unidad.inciso} (${unidad.vehiculo}); ajuste ${ajuste.monto.toFixed(2)}.`,
        tipo: 'sistema',
        fecha: fechaEfecto
    });
    return poliza.endosos[poliza.endosos.length - 1];
}

function crearVistaPreviaMovimientoFlotilla(poliza, {
    tipo,
    unidadNueva,
    unidadExistente,
    fechaEfecto = new Date(),
    montoEndosoManual,
    prorrateoAplicado
}) {
    const simulacion = JSON.parse(JSON.stringify(poliza));
    const polizaAntes = Number(simulacion.primaTotal) || 0;
    const recibosAntes = simulacion.recibos || [];
    const recibosPlanAntes = recibosAntes.filter(recibo =>
        /^REC-\d+$/i.test(String(recibo.numeroRecibo || ''))
    );
    const recibosPagados = contarRecibosPagados(simulacion);
    const pendientesAntes = recibosPlanAntes.filter(recibo =>
        ['pendiente', 'atrasado'].includes(String(recibo.estadoRecibo || '').toLowerCase())
    );
    const totalPagado = financialCalculator.roundMoney(recibosPlanAntes.reduce(
        (total, recibo) => total + (esReciboPagado(recibo) ? Number(recibo.montoRecibo) || 0 : 0),
        0
    ));
    const saldoPendienteAntes = financialCalculator.roundMoney(polizaAntes - totalPagado);
    const derechoDevengado = tipo === 'Baja'
        && simulacion.emisionEnPrimerPago !== false
        && (simulacion.recibos || []).some(recibo =>
            /^REC-1$/i.test(String(recibo.numeroRecibo || '')) && esReciboPagado(recibo)
        );
    const tasaRecargo = getTasaRecargoPoliza(simulacion);
    const derechoPorUnidadPredeterminado = prepararDerechoUnidadesFlotilla(
        simulacion,
        { nuevaUnidad: tipo === 'Alta' ? unidadNueva : undefined }
    );
    const derechoPorUnidad = tipo === 'Alta'
        && Number.isFinite(Number(unidadNueva?.gastosExpedicion))
        ? Number(unidadNueva.gastosExpedicion)
        : derechoPorUnidadPredeterminado;
    const derechosDevengadosAntes = (simulacion.endosos || []).reduce((total, endoso) => {
        const movimiento = endoso.movimientoUnidad;
        if (movimiento?.tipo !== 'Baja') return total;
        const conservado = Number(movimiento.derechoConservado);
        return total + (conservado > 0
            ? conservado
            : movimiento.derechoDevengado === true
                ? Number(movimiento.derechoUnidad) || 0
                : 0);
    }, 0);
    const derechoAntes = Number(simulacion.gastosExpedicion)
        || financialCalculator.roundMoney(
            sumarPrimaUnidadesFlotilla(
                simulacion.unidadesFlotilla.filter(item => item.estado === 'activa'),
                'gastosExpedicion'
            ) + derechosDevengadosAntes
        );
    const modoDerecho = simulacion.emisionEnPrimerPago === false
        ? 'Prorrateado'
        : '100% en 1er pago';
    const unidad = tipo === 'Alta'
        ? unidadNueva
        : simulacion.unidadesFlotilla.find(item => String(item._id) === String(unidadExistente._id));
    const derechoConservado = tipo === 'Baja' && recibosPagados > 0
        ? obtenerDerechoDevengadoEnBaja(simulacion, unidad)
        : 0;
    if (tipo === 'Alta') {
        simulacion.unidadesFlotilla.push(unidad);
    } else {
        unidad.estado = 'baja';
        unidad.fechaBaja = fechaEfecto;
    }
    const ajuste = calcularAjusteMovimientoFlotilla(simulacion, {
        tipo,
        unidad,
        tasaRecargo,
        derechoPorUnidad,
        montoEndosoManual: recibosPagados > 0 ? montoEndosoManual : undefined
    });
    const hayPagos = (simulacion.recibos || []).some(recibo =>
        esReciboPagado(recibo) || Number(recibo.montoPagado) > 0
    );
    const primaTotalOverride = tipo === 'Alta'
        ? polizaAntes + ajuste.monto
        : hayPagos
            ? polizaAntes - ajuste.monto
            : undefined;
    recalcularPrimaGlobalFlotilla(simulacion, {
        recargoRate: tasaRecargo,
        primaTotalOverride,
        derechoDevengadoAdicional: tipo === 'Baja' && recibosPagados > 0
            ? derechoConservado
            : 0,
        derechoEnSiguientePendiente: tipo === 'Alta'
            && simulacion.emisionEnPrimerPago !== false
            && recibosPagados > 0
            ? Number(unidad.gastosExpedicion) || 0
            : 0
    });
    if (recibosPagados > 0) {
        redistribuirRecibosPendientesMovimiento(simulacion, {
            tipo,
            derechoUnidadNueva: tipo === 'Alta' ? Number(unidad.gastosExpedicion) || 0 : 0
        });
    }
    ajuste.monto = financialCalculator.roundMoney(Math.abs(polizaAntes - simulacion.primaTotal));
    agregarRegistroMovimientoFlotilla(simulacion, {
        tipo,
        unidad,
        fechaEfecto,
        ajuste,
        primaTotalAntes: polizaAntes,
        primaTotalDespues: simulacion.primaTotal,
        derechoDevengado,
        derechoConservado
    });
    const recibosDespues = simulacion.recibos || [];
    const primerReciboAntes = recibosAntes.find(recibo => /^REC-1$/i.test(String(recibo.numeroRecibo || '')));
    const primerReciboDespues = recibosDespues.find(recibo => /^REC-1$/i.test(String(recibo.numeroRecibo || '')));
    const subsecuenteAntes = recibosAntes.find(recibo =>
        /^REC-(?!1$)\d+$/i.test(String(recibo.numeroRecibo || ''))
    );
    const subsecuenteDespues = recibosDespues.find(recibo =>
        /^REC-(?!1$)\d+$/i.test(String(recibo.numeroRecibo || ''))
    );
    const pendientesDespues = recibosDespues.filter(recibo =>
        /^REC-\d+$/i.test(String(recibo.numeroRecibo || ''))
        && ['pendiente', 'atrasado'].includes(String(recibo.estadoRecibo || '').toLowerCase())
    ).sort((a, b) => {
        const numeroA = Number(String(a.numeroRecibo || '').match(/\d+/)?.[0]) || 0;
        const numeroB = Number(String(b.numeroRecibo || '').match(/\d+/)?.[0]) || 0;
        return numeroA - numeroB;
    });
    const primeraPendiente = pendientesDespues[0];
    const demasPendientes = pendientesDespues.slice(1);
    const primerReciboPagado = recibosAntes.find(recibo =>
        /^REC-1$/i.test(String(recibo.numeroRecibo || '')) && esReciboPagado(recibo)
    );
    const derechoDespues = Number(simulacion.gastosExpedicion) || 0;
    return {
        primaTotalAntes: polizaAntes,
        primaTotalDespues: simulacion.primaTotal,
        primerReciboAntes: primerReciboAntes?.montoRecibo ?? null,
        primerReciboDespues: primerReciboDespues?.montoRecibo ?? null,
        primerPagoAntes: Number(poliza.primerPago) || Number(primerReciboAntes?.montoRecibo) || 0,
        primerPagoDespues: Number(simulacion.primerPago) || Number(primerReciboDespues?.montoRecibo) || 0,
        primerPagoYaPagado: primerReciboPagado
            ? `REC-1 ya pagado ($${Number(primerReciboPagado.montoRecibo || 0).toFixed(2)})`
            : null,
        subsecuenteAntes: Number(poliza.montoAbono) || Number(subsecuenteAntes?.montoRecibo) || 0,
        subsecuenteDespues: Number(simulacion.montoAbono) || Number(subsecuenteDespues?.montoRecibo) || 0,
        montoAjuste: ajuste.monto,
        montoEndoso: ajuste.monto,
        derechoAntes,
        derechoDespues,
        derechoDelta: financialCalculator.roundMoney(
            derechoDespues - derechoAntes
        ),
        modoDerecho,
        derechoDevengado,
        derechoUnidadNueva: tipo === 'Alta' ? Number(unidad.gastosExpedicion) || 0 : 0,
        derechoCobroRecibo: tipo === 'Alta' && simulacion.emisionEnPrimerPago !== false
            ? primeraPendiente?.numeroRecibo || null
            : null,
        siguienteReciboPendiente: primeraPendiente
            ? `${primeraPendiente.numeroRecibo}: $${Number(primeraPendiente.montoRecibo || 0).toFixed(2)}`
            : null,
        demasRecibosPendientes: demasPendientes.length
            ? `${demasPendientes[0].numeroRecibo} a ${demasPendientes[demasPendientes.length - 1].numeroRecibo}: $${Number(demasPendientes[0].montoRecibo || 0).toFixed(2)} c/u`
            : null,
        saldoPendienteAntes,
        saldoPendienteDespues: Number(simulacion.saldoPendiente) || 0,
        recibosPagados,
        prorrateoAplicado: prorrateoAplicado || (tipo === 'Alta'
            ? '100% según PDF'
            : `${pendientesAntes.length}/${recibosPlanAntes.length || 0} recibos pendientes`)
    };
}

function reestructurarRecibosPorPrimerMonto(recibos, primaTotal, montoPrimerRecibo, opciones = {}) {
    if (!Array.isArray(recibos) || !recibos.length || !Number.isFinite(Number(montoPrimerRecibo))) {
        return recibos;
    }
    const recibosResultado = recibos.map(recibo =>
        recibo?.toObject ? recibo.toObject() : { ...recibo }
    );
    const primero = recibosResultado[0];
    const estadoPrimero = String(primero.estadoRecibo || primero.estado || '').toLowerCase();
    if (esReciboBloqueado(primero) || !['pendiente', 'atrasado'].includes(estadoPrimero)) {
        return recibosResultado;
    }

    const primerMontoCentavos = Math.round(Number(montoPrimerRecibo) * 100);
    primero.montoRecibo = primerMontoCentavos / 100;
    const recibosRestantesPendientes = recibosResultado
        .slice(1)
        .map((recibo, indice) => ({ recibo, indice: indice + 1 }))
        .filter(({ recibo }) => !esReciboBloqueado(recibo)
            && ['pendiente', 'atrasado'].includes(String(recibo.estadoRecibo || recibo.estado || '').toLowerCase()));
    if (recibosRestantesPendientes.length) {
        const montoBloqueadoCentavos = recibosResultado
            .slice(1)
            .filter(recibo => esReciboBloqueado(recibo)
                || !['pendiente', 'atrasado'].includes(
                    String(recibo.estadoRecibo || recibo.estado || '').toLowerCase()
                ))
            .reduce((total, recibo) => total + Math.round((Number(recibo.montoRecibo) || 0) * 100), 0);
        const totalCentavos = Math.round((Number(primaTotal) || 0) * 100);
        const saldoCentavos = Math.max(0, totalCentavos - primerMontoCentavos - montoBloqueadoCentavos);
        const montoBaseCentavos = Math.floor(saldoCentavos / recibosRestantesPendientes.length);
        let centavosRestantes = saldoCentavos - montoBaseCentavos * recibosRestantesPendientes.length;

        recibosRestantesPendientes.forEach(({ recibo }) => {
            const montoCentavos = montoBaseCentavos + (centavosRestantes > 0 ? 1 : 0);
            if (centavosRestantes > 0) centavosRestantes -= 1;
            recibo.montoRecibo = montoCentavos / 100;
        });
    }
    if (opciones.recalcularPagoNeto === true) {
        asignarMontosNetosPendientes(recibosResultado, {
            ...opciones,
            primaTotal,
            numeroPagos: recibosResultado.length,
            montosRecibo: recibosResultado.map(recibo => recibo.montoRecibo)
        });
    }
    return recibosResultado;
}

function esReciboBloqueado(recibo) {
    return recibo?.liquidadoConAjuste === true
        || ['pagado', 'pagado_completo'].includes(
            String(recibo?.estadoRecibo || recibo?.estado || '').toLowerCase()
        );
}

function asignarMontosNetosPendientes(recibos, opciones) {
    const netosCalculados = calcularPagosNetosConAbonosManuales({
        ...opciones,
        numeroPagos: recibos.length,
        montosRecibo: recibos.map(recibo => recibo.montoRecibo)
    }).map(financialCalculator.toCents);
    const pendientes = [];
    let montoNetoBloqueadoCentavos = 0;
    recibos.forEach((recibo, indice) => {
        const estado = String(recibo.estadoRecibo || recibo.estado || '').toLowerCase();
        if (esReciboBloqueado(recibo)
            || !['pendiente', 'atrasado'].includes(estado)) {
            montoNetoBloqueadoCentavos += financialCalculator.toCents(recibo.montoPagoNeto);
        } else {
            pendientes.push(indice);
        }
    });
    if (!pendientes.length) return;

    const montoNetoObjetivoCentavos = netosCalculados.reduce((total, monto) => total + monto, 0)
        - montoNetoBloqueadoCentavos;
    let diferenciaCentavos = montoNetoObjetivoCentavos - pendientes.reduce(
        (total, indice) => total + netosCalculados[indice],
        0
    );
    if (diferenciaCentavos >= 0) {
        netosCalculados[pendientes[0]] += diferenciaCentavos;
    } else {
        for (const indice of pendientes) {
            const ajuste = Math.min(netosCalculados[indice], -diferenciaCentavos);
            netosCalculados[indice] -= ajuste;
            diferenciaCentavos += ajuste;
            if (diferenciaCentavos === 0) break;
        }
    }
    pendientes.forEach(indice => {
        recibos[indice].montoPagoNeto = financialCalculator.fromCents(netosCalculados[indice]);
    });
}

const generarCalendarioRecibos = (primaTotal, fechaInicio, tipoPago, primerPago, montoAbono, opciones = {}) => {
    const recibos = [];
    const duracionMeses = normalizarDuracionMeses(opciones.duracionMeses) || 12;
    const mesesIntervalo = obtenerIntervaloMeses(tipoPago);
    const totalRecibos = obtenerNumeroRecibosPorTipo(tipoPago, duracionMeses);

    const indiceInicial = Math.max(0, Number(opciones.indiceInicial) || 0);
    const indicesRecibos = Array.isArray(opciones.indices)
        ? opciones.indices
        : Array.from({ length: Number.isInteger(opciones.cantidadRecibos)
            ? Math.min(totalRecibos, Math.max(0, opciones.cantidadRecibos))
            : totalRecibos }, (_, index) => indiceInicial + index);
    
    const tablaRecibos = financialCalculator.generarTablaRecibos({
        primaTotal,
        tipoPago,
        duracionMeses,
        fechaInicio,
        primaNeta: opciones.primaNeta,
        otrosServiciosContratados: opciones.otrosServiciosContratados,
        recargos: opciones.recargos,
        gastosExpedicion: opciones.gastosExpedicion,
        montoAbono,
        primerPago,
        emisionEnPrimerPago: opciones.emisionEnPrimerPago,
        forzarDerechoPrimerPago: opciones.emisionEnPrimerPago,
        derechoEmision: opciones.gastosExpedicion
    });
    const montosPlan = tablaRecibos.map(recibo => recibo.montoRecibo);
    const pagosNetosDistribuidos = calcularPagosNetosConAbonosManuales({
        primaNeta: opciones.primaNeta,
        otrosServiciosContratados: opciones.otrosServiciosContratados,
        primaTotal,
        gastosExpedicion: opciones.gastosExpedicion,
        recargos: opciones.recargos,
        montoAbono,
        primerPago,
        emisionEnPrimerPago: opciones.emisionEnPrimerPago,
        numeroPagos: totalRecibos,
        montosRecibo: montosPlan
    });
    const fechaBase = normalizarFechaLocal(fechaInicio) || new Date(`${String(fechaInicio).slice(0, 10)}T12:00:00`);
    
    for (let i = 0; i < totalRecibos; i++) {
        const indicePlan = indicesRecibos[i] ?? i;
        const montoDelMes = Number(montosPlan[indicePlan]) || 0;

        let fechaVencimiento;
        if (i === 0) {
            fechaVencimiento = new Date(fechaBase);
        } else {
            fechaVencimiento = sumarMesesSeguro(fechaBase, i * mesesIntervalo);
        }

        recibos.push({
            numeroRecibo: `REC-${indicePlan + 1}`,
            montoRecibo: montoDelMes,
            montoPagoNeto: pagosNetosDistribuidos[indicePlan],
            fechaVencimientoRecibo: fechaVencimiento,
            fechaFinGraciaRecibo: new Date(fechaVencimiento.getTime() + DIAS_GRACIA_RECIBO_MS),
            estadoRecibo: 'pendiente',
            periodoCobertura: `${i + 1}/${totalRecibos}`
        });
    }
    return recibos;
};

const esReciboPagado = recibo =>
    String(recibo?.estadoRecibo || recibo?.estado || '').toLowerCase() === 'pagado';

const obtenerMontoRealRecibo = recibo => {
    const montoPagado = Number(recibo?.montoPagado);
    return recibo?.liquidadoConAjuste === true
        && Number.isFinite(montoPagado)
        && montoPagado >= 0
        ? montoPagado
        : Number(recibo?.montoRecibo) || 0;
};

const regenerarRecibosPendientes = ({
    recibosActuales = [],
    primaTotal,
    fechaInicio,
    tipoPago,
    duracionMeses = 12,
    primerPago,
    montoAbono,
    primaNeta,
    recargos,
    derechoEnSiguientePendiente = 0,
    otrosServiciosContratados,
    gastosExpedicion,
    emisionEnPrimerPago = false,
    recalcularPagoNeto = false,
    forzarRecalculo = false
}) => {
    const duracionNormalizada = normalizarDuracionMeses(duracionMeses) || 12;
    const cantidadTotal = obtenerNumeroRecibosPorTipo(tipoPago, duracionNormalizada);
    const redondearCentavos = monto => Number((Number(monto) || 0).toFixed(2));
    const costoTotal = redondearCentavos(Math.max(0, Number(primaTotal) || 0));
    const recibosPagadosActuales = recibosActuales.filter(esReciboBloqueado).length;
    const diferenciaImportesManuales = Number(primerPago) + Number(montoAbono) * (cantidadTotal - 1) - costoTotal;
    const importesManuales = Array(cantidadTotal).fill(financialCalculator.toCents(montoAbono));
    importesManuales[0] = financialCalculator.toCents(primerPago);
    importesManuales[cantidadTotal - 1] += financialCalculator.toCents(costoTotal)
        - importesManuales.reduce((total, importe) => total + importe, 0);
    const usarImportesManuales = recibosPagadosActuales === 0
        && cantidadTotal > 1
        && Number(primerPago) > 0
        && Number(montoAbono) > 0
        && Math.abs(diferenciaImportesManuales) <= 0.15
        && importesManuales[cantidadTotal - 1] > 0;
    const recalcularDesdeDesglose = recibosPagadosActuales === 0
        && cantidadTotal > 1
        && !usarImportesManuales;
    let montosPlan = calcularMontosRecibos({
        primaTotal: costoTotal,
        primaNeta,
        recargos,
        otrosServiciosContratados,
        gastosExpedicion,
        montoAbono: recalcularDesdeDesglose ? 0 : montoAbono,
        primerPago: recalcularDesdeDesglose ? 0 : primerPago,
        emisionEnPrimerPago,
        numeroPagos: cantidadTotal
    });
    if (usarImportesManuales) {
        montosPlan = importesManuales.map(financialCalculator.fromCents);
    }
    const indiceDerechoPendiente = derechoEnSiguientePendiente > 0
        ? recibosActuales.findIndex(recibo =>
            ['pendiente', 'atrasado'].includes(String(recibo.estadoRecibo || recibo.estado || '').toLowerCase())
        )
        : -1;
    let pagosNetosDistribuidos = calcularPagosNetosConAbonosManuales({
        primaNeta,
        otrosServiciosContratados,
        primaTotal: costoTotal,
        gastosExpedicion,
        recargos,
        montoAbono: recalcularDesdeDesglose ? 0 : montoAbono,
        primerPago,
        emisionEnPrimerPago,
        numeroPagos: cantidadTotal,
        montosRecibo: montosPlan
    });
    const recibosPorIndice = new Map();

    recibosActuales.forEach((recibo, indiceOriginal) => {
        const numeroRecibo = Number(String(recibo.numeroRecibo || '').match(/\d+/)?.[0]);
        const numeroPeriodo = Number(String(recibo.periodoCobertura || '').match(/^(\d+)/)?.[1]);
        let indicePlan = Number.isFinite(numeroRecibo) && numeroRecibo > 0
            ? numeroRecibo - 1
            : Number.isFinite(numeroPeriodo) && numeroPeriodo > 0
                ? numeroPeriodo - 1
                : indiceOriginal;
        if (indicePlan < 0 || indicePlan >= cantidadTotal || recibosPorIndice.has(indicePlan)) {
            indicePlan = Array.from({ length: cantidadTotal }, (_, indice) => indice)
                .find(indice => !recibosPorIndice.has(indice));
        }
        if (indicePlan !== undefined) {
            recibosPorIndice.set(indicePlan, recibo.toObject ? recibo.toObject() : { ...recibo });
        }
    });
    const conservarDistribucionPagoNeto = !recalcularPagoNeto
        && Array.from({ length: cantidadTotal }, (_, indice) => recibosPorIndice.get(indice))
            .every(recibo => recibo?.montoPagoNeto !== null
                && recibo?.montoPagoNeto !== undefined
                && recibo?.montoPagoNeto !== ''
                && Number.isFinite(Number(recibo.montoPagoNeto))
                && Number(recibo.montoPagoNeto) >= 0);
    if (conservarDistribucionPagoNeto) {
        pagosNetosDistribuidos = pagosNetosDistribuidos.map((monto, indice) => {
            const montoExistente = Number(recibosPorIndice.get(indice)?.montoPagoNeto);
            return Number.isFinite(montoExistente) && montoExistente >= 0
                ? montoExistente
                : monto;
        });
    }

    const fechaBase = normalizarFechaLocal(fechaInicio) || new Date(fechaInicio);
    const mesesIntervalo = obtenerIntervaloMeses(tipoPago);
    const recibosRegenerados = Array.from({ length: cantidadTotal }, (_, indicePlan) => {
        const reciboActual = recibosPorIndice.get(indicePlan) || {};
        const estadoRecibo = String(reciboActual.estadoRecibo || reciboActual.estado || 'pendiente').toLowerCase();
        const fechaVencimiento = sumarMesesSeguro(fechaBase, indicePlan * mesesIntervalo);

        if (esReciboBloqueado(reciboActual)
            || (!forzarRecalculo && estadoRecibo !== 'pendiente' && estadoRecibo !== 'atrasado')) {
            return reciboActual;
        }

        const reciboRegenerado = {
            ...reciboActual,
            numeroRecibo: reciboActual.numeroRecibo || `REC-${indicePlan + 1}`,
            periodoCobertura: `${indicePlan + 1}/${cantidadTotal}`,
            montoRecibo: montosPlan[indicePlan],
            montoPagoNeto: pagosNetosDistribuidos[indicePlan],
            fechaVencimientoRecibo: fechaVencimiento,
            fechaFinGraciaRecibo: new Date(fechaVencimiento.getTime() + DIAS_GRACIA_RECIBO_MS),
            estadoRecibo
        };

        if (forzarRecalculo) {
            reciboRegenerado.montoPagado = reciboActual.montoPagado !== undefined
                && reciboActual.montoPagado !== null
                ? Number(reciboActual.montoPagado)
                : (estadoRecibo === 'pagado' ? Number(reciboActual.montoRecibo) || 0 : 0);
            if (reciboActual.liquidadoConAjuste === true) {
                reciboRegenerado.montoRecibo = obtenerMontoRealRecibo(reciboActual);
            }
        }

        return reciboRegenerado;
    });

    if (!forzarRecalculo) {
        const recibosRecalculables = [];
        let montoBloqueadoCentavos = 0;
        let montoNetoBloqueadoCentavos = 0;
        recibosRegenerados.forEach((recibo, indice) => {
            const estado = String(recibo.estadoRecibo || recibo.estado || '').toLowerCase();
            if (!esReciboBloqueado(recibo)
                && (estado === 'pendiente' || estado === 'atrasado')) {
                recibosRecalculables.push(indice);
                montoBloqueadoCentavos += Math.round((Number(recibo.montoPagado) || 0) * 100);
            } else if (esReciboBloqueado(recibo)) {
                montoBloqueadoCentavos += Math.round(
                    (Number(recibo.montoPagado ?? recibo.montoRecibo) || 0) * 100
                );
                montoNetoBloqueadoCentavos += Math.round((Number(recibo.montoPagoNeto) || 0) * 100);
            }
        });

        const montoDisponibleCentavos = Math.round(costoTotal * 100) - montoBloqueadoCentavos;
        const pesoTotal = recibosRecalculables.reduce(
            (total, indice) => total + Math.max(0, Number(montosPlan[indice]) || 0),
            0
        );
        const distribuirMonto = (totalCentavos, obtenerMonto, actualizarMonto) => {
            let centavosDistribuidos = 0;
            recibosRecalculables.forEach((indice, posicion) => {
                const peso = Math.max(0, Number(obtenerMonto(indice)) || 0);
                const centavos = posicion === recibosRecalculables.length - 1
                    ? totalCentavos - centavosDistribuidos
                    : Math.floor(
                        totalCentavos
                        * (pesoTotal > 0 ? peso / pesoTotal : 1 / recibosRecalculables.length)
                    );
                actualizarMonto(indice, centavos / 100);
                centavosDistribuidos += centavos;
            });
        };

        if (recibosRecalculables.length > 0) {
            if (derechoEnSiguientePendiente > 0 && indiceDerechoPendiente >= 0
                && recibosRecalculables.includes(indiceDerechoPendiente)) {
                const derechoCentavos = Math.round(
                    Number(derechoEnSiguientePendiente) * 1.16 * 100
                );
                const montoBaseCentavos = montoDisponibleCentavos - derechoCentavos;
                if (montoBaseCentavos < 0) {
                    throw Object.assign(
                        new Error('El saldo pendiente no alcanza para el derecho de la unidad agregada.'),
                        { statusCode: 409 }
                    );
                }
                distribuirMonto(
                    montoBaseCentavos,
                    indice => montosPlan[indice],
                    (indice, monto) => {
                        const parcialPagado = Math.round((Number(recibosRegenerados[indice].montoPagado) || 0) * 100);
                        recibosRegenerados[indice].montoRecibo = (monto * 100 + parcialPagado) / 100;
                    }
                );
                recibosRegenerados[indiceDerechoPendiente].montoRecibo = financialCalculator.roundMoney(
                    (Number(recibosRegenerados[indiceDerechoPendiente].montoRecibo) || 0)
                    + derechoCentavos / 100
                );
            } else if (recibosRecalculables.length === cantidadTotal && montoBloqueadoCentavos === 0) {
                let montoPlanificado = 0;
                recibosRecalculables.forEach((indice, posicion) => {
                    const monto = Math.round((Number(montosPlan[indice]) || 0) * 100);
                    recibosRegenerados[indice].montoRecibo = monto / 100;
                    montoPlanificado += monto;
                    if (posicion === recibosRecalculables.length - 1) {
                        recibosRegenerados[indice].montoRecibo = (
                            monto + montoDisponibleCentavos - montoPlanificado
                        ) / 100;
                    }
                });
            } else {
                distribuirMonto(
                    montoDisponibleCentavos,
                    indice => montosPlan[indice],
                    (indice, monto) => {
                        const parcialPagado = Math.round((Number(recibosRegenerados[indice].montoPagado) || 0) * 100);
                        recibosRegenerados[indice].montoRecibo = (monto * 100 + parcialPagado) / 100;
                    }
                );
            }
            if (!conservarDistribucionPagoNeto && !recalcularPagoNeto) {
                const montoNetoDisponibleCentavos = Math.round(
                    pagosNetosDistribuidos.reduce((total, monto) => total + (Number(monto) || 0), 0) * 100
                ) - montoNetoBloqueadoCentavos;
                if (montoNetoDisponibleCentavos >= 0) {
                    distribuirMonto(
                        montoNetoDisponibleCentavos,
                        indice => montosPlan[indice],
                        (indice, monto) => { recibosRegenerados[indice].montoPagoNeto = monto; }
                    );
                }
            }
        }
    }
    if (recalcularPagoNeto) {
        asignarMontosNetosPendientes(recibosRegenerados, {
            primaNeta,
            otrosServiciosContratados,
            primaTotal: costoTotal,
            gastosExpedicion,
            recargos,
            montoAbono,
            primerPago,
            emisionEnPrimerPago
        });
    }

    return recibosRegenerados;
};

const calcularPagoNeto = (
    primaNeta,
    cantidadRecibos = 1,
    indiceRecibo = 0,
    opciones = {}
) => {
    return calcularPagosNetosConAbonosManuales({
        primaNeta,
        otrosServiciosContratados: opciones.otrosServiciosContratados,
        primaTotal: opciones.primaTotal,
        gastosExpedicion: opciones.gastosExpedicion,
        montoAbono: opciones.montoAbono,
        primerPago: opciones.primerPago,
        emisionEnPrimerPago: opciones.emisionEnPrimerPago,
        numeroPagos: cantidadRecibos
    })[indiceRecibo] || 0;
};


function datosClienteDesdeModelo(cliente) {
    return {
        clienteId: cliente._id,
        nombre: cliente.nombre,
        email: cliente.email || '',
        telefono: cliente.telefono || ''
    };
}

async function vincularOCrearCliente({
    empresaId,
    asesorId,
    clienteNombre,
    clienteEmail,
    clienteTelefono,
    clienteId,
    actualizarNombreCliente = true
}) {
    const vacio = { clienteId: null, nombre: '', email: '', telefono: '' };

    if (clienteId) {
        const existente = await Cliente.findOne({ _id: clienteId, empresaId, deletedAt: null });
        if (existente) {
            let changed = false;
            if (actualizarNombreCliente
                && clienteNombre !== undefined
                && clienteNombre !== null
                && existente.nombre !== clienteNombre.trim()) {
                existente.nombre = clienteNombre.trim();
                changed = true;
            }
            if (clienteEmail !== undefined && clienteEmail !== null && existente.email !== clienteEmail.trim()) {
                existente.email = clienteEmail.trim();
                changed = true;
            }
            if (clienteTelefono !== undefined && clienteTelefono !== null && existente.telefono !== clienteTelefono.trim()) {
                existente.telefono = clienteTelefono.trim();
                changed = true;
            }
            if (changed) await existente.save();
            return datosClienteDesdeModelo(existente);
        }
    }

    const nombreNorm = (clienteNombre || '').trim();
    if (!nombreNorm) return vacio;

    let cliente = await Cliente.findOne({ empresaId, nombre: nombreNorm, deletedAt: null });

    if (!cliente) {
        cliente = new Cliente({
            empresaId,
            asesorId,
            nombre: nombreNorm,
            email: clienteEmail ? clienteEmail.trim() : '',
            telefono: clienteTelefono ? clienteTelefono.trim() : ''
        });
        await cliente.save();
        return datosClienteDesdeModelo(cliente);
    }

    let changed = false;
    if (clienteEmail !== undefined && clienteEmail !== null && cliente.email !== clienteEmail.trim()) {
        cliente.email = clienteEmail.trim();
        changed = true;
    }
    if (clienteTelefono !== undefined && clienteTelefono !== null && cliente.telefono !== clienteTelefono.trim()) {
        cliente.telefono = clienteTelefono.trim();
        changed = true;
    }
    if (changed) await cliente.save();

    return datosClienteDesdeModelo(cliente);
}

const obtenerFlotillasCliente = async (req, res) => {
    const empresaId = req.tenantFilter?.empresaId || req.user?.empresaId || req.usuario?.empresaId;
    const clienteId = String(req.params.clienteId || '');
    if (!empresaId) return res.status(403).json({ success: false, error: 'No se pudo determinar la empresa del usuario.' });
    if (!mongoose.Types.ObjectId.isValid(clienteId)) {
        return res.status(400).json({ success: false, error: 'El identificador del cliente no es válido.' });
    }
    try {
        const cliente = await Cliente.exists({ _id: clienteId, empresaId, deletedAt: null });
        if (!cliente) return res.status(404).json({ success: false, error: 'Cliente no encontrado.' });
        const flotillas = await Flotilla.find({ empresaId, clienteId, deletedAt: null })
            .select('_id nombre descripcion')
            .sort({ nombre: 1 })
            .lean();
        return res.json({ success: true, flotillas });
    } catch (error) {
        console.error('[obtenerFlotillasCliente] Error:', mensajeDriveSeguro(error));
        return res.status(500).json({ success: false, error: 'No se pudieron obtener las flotillas del cliente.' });
    }
};

const crearFlotilla = async (req, res) => {
    const empresaId = req.tenantFilter?.empresaId || req.user?.empresaId || req.usuario?.empresaId;
    const clienteId = String(req.body?.clienteId || '');
    const nombre = typeof req.body?.nombre === 'string' ? req.body.nombre.trim() : '';
    const descripcion = typeof req.body?.descripcion === 'string' ? req.body.descripcion.trim() : '';
    if (!empresaId) return res.status(403).json({ success: false, error: 'No se pudo determinar la empresa del usuario.' });
    if (!mongoose.Types.ObjectId.isValid(clienteId) || !nombre || nombre.length > 120 || descripcion.length > 500) {
        return res.status(400).json({ success: false, error: 'El cliente, nombre y descripción de la flotilla deben ser válidos.' });
    }
    try {
        const cliente = await Cliente.exists({ _id: clienteId, empresaId, deletedAt: null });
        if (!cliente) return res.status(404).json({ success: false, error: 'Cliente no encontrado.' });
        const nombreDuplicado = await Flotilla.exists({
            empresaId,
            clienteId,
            deletedAt: null,
            nombre: new RegExp(`^${nombre.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')
        });
        if (nombreDuplicado) {
            return res.status(409).json({ success: false, error: 'Ya existe una flotilla con ese nombre para el cliente.' });
        }
        const flotilla = await Flotilla.create({ empresaId, clienteId, nombre, descripcion });
        return res.status(201).json({ success: true, flotilla });
    } catch (error) {
        console.error('[crearFlotilla] Error:', mensajeDriveSeguro(error));
        return res.status(500).json({ success: false, error: 'No se pudo crear la flotilla.' });
    }
};

const actualizarFlotilla = async (req, res) => {
    const empresaId = req.tenantFilter?.empresaId || req.user?.empresaId || req.usuario?.empresaId;
    const flotillaId = String(req.params.flotillaId || '');
    const nombre = typeof req.body?.nombre === 'string' ? req.body.nombre.trim() : '';
    const descripcion = typeof req.body?.descripcion === 'string' ? req.body.descripcion.trim() : undefined;
    if (!empresaId) return res.status(403).json({ success: false, error: 'No se pudo determinar la empresa del usuario.' });
    if (!mongoose.Types.ObjectId.isValid(flotillaId)
        || !nombre
        || nombre.length > 120
        || descripcion !== undefined && descripcion.length > 500) {
        return res.status(400).json({ success: false, error: 'El identificador, nombre o descripción de la flotilla no son válidos.' });
    }
    try {
        const flotilla = await Flotilla.findOne({ _id: flotillaId, empresaId, deletedAt: null });
        if (!flotilla) return res.status(404).json({ success: false, error: 'Flotilla no encontrada.' });
        const nombreDuplicado = await Flotilla.exists({
            _id: { $ne: flotilla._id },
            empresaId,
            clienteId: flotilla.clienteId,
            deletedAt: null,
            nombre: new RegExp(`^${nombre.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')
        });
        if (nombreDuplicado) {
            return res.status(409).json({ success: false, error: 'Ya existe una flotilla con ese nombre para el cliente.' });
        }
        flotilla.nombre = nombre;
        if (descripcion !== undefined) flotilla.descripcion = descripcion;
        await flotilla.save();
        return res.json({ success: true, flotilla });
    } catch (error) {
        console.error('[actualizarFlotilla] Error:', mensajeDriveSeguro(error));
        return res.status(500).json({ success: false, error: 'No se pudo actualizar la flotilla.' });
    }
};

const crearPoliza = async (req, res) => {
    let nuevaPoliza;
    let polizaAnteriorRenovada = null;
    let estadoAnteriorPolizaAnterior;
    let yaRenovadaAnterior;
    try {
        const { numeroPoliza, cliente, clienteEmail, clienteTelefono, numeroSerie, descripcionVehiculo, vehiculo, placas, motor, tipoPago, conductoPago, duracionMeses: duracionMesesSolicitada, tipoSeguro, tipoPoliza, aseguradora, fechas, primaTotal, moneda, primaNeta, otrosServiciosContratados: otrosServiciosSolicitados, gastosExpedicion, recargoPagoFraccionado, iva, emisionEnPrimerPago, documentoDriveId, inciso, paquete, montoAbono, primerPago, diasAnticipacionAviso, clienteId, asesorId, estado } = req.body;
        const clienteTelefonoNormalizado = String(clienteTelefono ?? '').trim();
        const duplicateAction = req.body.duplicateAction || null;
        if (duplicateAction && !['independent', 'renewal'].includes(duplicateAction)) {
            return res.status(400).json({ success: false, error: 'La acción para resolver duplicados no es válida.' });
        }
        const cargoAutomatico = validarCamposCargoAutomatico(req.body);
        if (cargoAutomatico.error) {
            return res.status(400).json({ error: cargoAutomatico.error });
        }
        if (estado !== undefined && !ESTADOS_POLIZA_VALIDOS.includes(estado)) {
            return res.status(400).json({ error: 'El estado de póliza no es válido.' });
        }
        if (moneda !== undefined && !['MXN', 'USD'].includes(moneda)) {
            return res.status(400).json({ error: 'La moneda debe ser MXN o USD.' });
        }
        if (tipoPoliza !== undefined && !['Individual', 'Flotilla'].includes(tipoPoliza)) {
            return res.status(400).json({ error: 'El tipo de póliza no es válido.' });
        }
        const unidadesFlotillaEntrada = Array.isArray(req.body.unidadesFlotilla)
            ? req.body.unidadesFlotilla
            : [];
        if (unidadesFlotillaEntrada.length > 500) {
            return res.status(413).json({ error: 'La póliza no puede exceder 500 unidades de flotilla.' });
        }
        if (unidadesFlotillaEntrada.length > 1 && tipoPoliza !== 'Flotilla') {
            return res.status(400).json({ error: 'Las unidades extraídas requieren modalidad de póliza Flotilla.' });
        }
        const unidadIndividualExtraida = unidadesFlotillaEntrada.length === 1
            ? normalizarUnidadFlotilla(unidadesFlotillaEntrada[0], 0)
            : null;
        const unidadesFlotilla = unidadesFlotillaEntrada.length > 1
            ? unidadesFlotillaEntrada.map(normalizarUnidadFlotilla)
            : [];
        const tipoPolizaFinal = unidadIndividualExtraida
            ? 'Individual'
            : tipoPoliza || 'Individual';
        const numeroSerieFinal = numeroSerie || req.body.serie || unidadIndividualExtraida?.serie || '';
        const vehiculoFinal = vehiculo || unidadIndividualExtraida?.vehiculo || '';
        const descripcionVehiculoFinal = descripcionVehiculo
            || [unidadIndividualExtraida?.vehiculo, unidadIndividualExtraida?.modelo].filter(Boolean).join(' ')
            || '';
        const placasFinal = placas || unidadIndividualExtraida?.placas || '';
        const motorFinal = motor || unidadIndividualExtraida?.motor || '';
        const primaTotalFinal = Number(primaTotal) || Number(unidadIndividualExtraida?.primaTotal) || 0;
        const primaNetaFinal = Number(primaNeta) || Number(unidadIndividualExtraida?.primaNeta) || 0;
        const gastosExpedicionFinal = Number(gastosExpedicion)
            || Number(unidadIndividualExtraida?.gastosExpedicion)
            || 0;
        const recargoPagoFraccionadoFinal = Number(recargoPagoFraccionado)
            || Number(unidadIndividualExtraida?.financiamiento)
            || 0;
        const ivaFinal = Number(iva) || Number(unidadIndividualExtraida?.iva) || 0;
        const primerPagoFinal = primerPago === undefined || primerPago === null || primerPago === ''
            ? Number(unidadIndividualExtraida?.primerPago) || 0
            : Number(primerPago);
        if (!Number.isFinite(primerPagoFinal) || primerPagoFinal < 0) {
            return res.status(400).json({ error: 'El primer pago debe ser un monto válido mayor o igual a cero.' });
        }
        const proximoPagoSolicitado = req.body.proximoPago
            ? normalizarFechaLocal(req.body.proximoPago)
            : null;
        if (req.body.proximoPago && !proximoPagoSolicitado) {
            return res.status(400).json({ error: 'La fecha del próximo pago no es válida.' });
        }
        const incisosNuevos = new Set();
        for (const [indice, unidad] of unidadesFlotilla.entries()) {
            const incisoClave = unidad.inciso.toLowerCase();
            if (incisosNuevos.has(incisoClave)) {
                return res.status(400).json({ error: `El inciso "${unidad.inciso}" está duplicado (fila ${indice + 1}).` });
            }
            incisosNuevos.add(incisoClave);
        }
        const otrosServiciosContratados = otrosServiciosSolicitados === undefined
            || otrosServiciosSolicitados === null
            || otrosServiciosSolicitados === ''
            ? 0
            : Number(otrosServiciosSolicitados);
        if (!Number.isFinite(otrosServiciosContratados) || otrosServiciosContratados < 0) {
            return res.status(400).json({ error: 'Otros servicios debe ser un monto válido mayor o igual a 0.' });
        }
        const duracionMeses = normalizarDuracionMeses(duracionMesesSolicitada);
        if (duracionMeses === null) {
            return res.status(400).json({ error: 'La duración debe ser un número entero de meses igual o mayor a 1.' });
        }

        // Respetar la empresa seleccionada por el tenant filter, si existe.
        const empresaId = req.tenantFilter?.empresaId || req.user.empresaId;

        const filtroTenant = { ...(req.tenantFilter || {}), empresaId };
        const numeroSerieIngresado = numeroSerieFinal;
        const numeroPolizaNormalizado = typeof numeroPoliza === 'string'
            ? numeroPoliza.trim()
            : numeroPoliza;
        const polizaActivaExistente = await Poliza.findOne({
            ...filtroTenant,
            numeroPoliza: numeroPolizaNormalizado,
            deletedAt: null
        }).lean();
        if (polizaActivaExistente) {
            return res.status(409).json({
                ok: false,
                code: 'POLIZA_DUPLICADA',
                message: 'El número de póliza ya está registrado en el sistema.'
            });
        }

        const polizaEnPapelera = await Poliza.findOne({
            ...filtroTenant,
            numeroPoliza: numeroPolizaNormalizado,
            deletedAt: { $ne: null }
        }).select('_id numeroPoliza cliente aseguradora fechas estado').lean();
        if (polizaEnPapelera) {
            return res.status(409).json({
                ok: false,
                code: 'POLIZA_EN_PAPELERA',
                message: 'La póliza ya existe en la papelería de reciclaje.',
                polizaExistente: {
                    _id: polizaEnPapelera._id,
                    numeroPoliza: polizaEnPapelera.numeroPoliza,
                    cliente: polizaEnPapelera.cliente,
                    aseguradora: polizaEnPapelera.aseguradora,
                    fechas: polizaEnPapelera.fechas,
                    estado: polizaEnPapelera.estado
                }
            });
        }

        const serieNormalizada = normalizarIdentificadorVehiculo(numeroSerieIngresado);
        const placasNormalizadas = normalizarIdentificadorVehiculo(placasFinal);
        const condicionesIdentificador = [];
        if (serieNormalizada) {
            const serieRegex = crearRegexIdentificadorVehiculo(serieNormalizada);
            condicionesIdentificador.push(
                { numeroSerie: serieRegex },
                { 'unidadesFlotilla.serie': serieRegex }
            );
        }
        if (placasNormalizadas) {
            const placasRegex = crearRegexIdentificadorVehiculo(placasNormalizadas);
            condicionesIdentificador.push(
                { placas: placasRegex },
                { 'unidadesFlotilla.placas': placasRegex }
            );
        }

        let coincidenciasVehiculo = [];
        if (duplicateAction !== 'independent' && condicionesIdentificador.length) {
            const polizasCoincidentes = await Poliza.find({
                ...filtroTenant,
                $and: [
                    {
                        $or: [
                            { deletedAt: { $ne: null } },
                            {
                                deletedAt: null,
                                estado: { $in: ['Activa', 'Por Vencer', 'Vencida', 'PendienteRenovacion'] }
                            }
                        ]
                    },
                    { $or: condicionesIdentificador }
                ]
            })
                .select('_id numeroPoliza cliente aseguradora fechas estado yaRenovada deletedAt numeroSerie placas unidadesFlotilla.serie unidadesFlotilla.placas')
                .limit(25)
                .lean();

            coincidenciasVehiculo = polizasCoincidentes.map(poliza => ({
                _id: poliza._id,
                numeroPoliza: poliza.numeroPoliza,
                cliente: poliza.cliente,
                aseguradora: poliza.aseguradora,
                fechas: poliza.fechas,
                estado: poliza.estado,
                yaRenovada: poliza.yaRenovada === true,
                deletedAt: poliza.deletedAt || null,
                identificadoresCoincidentes: obtenerCoincidenciasIdentificadoresVehiculo(
                    poliza,
                    serieNormalizada,
                    placasNormalizadas
                )
            })).filter(poliza => poliza.identificadoresCoincidentes.length > 0);
        }

        if (duplicateAction === 'renewal') {
            const polizaAnteriorId = String(req.body.polizaAnteriorId || '');
            const coincidenciaSeleccionada = coincidenciasVehiculo.find(poliza =>
                String(poliza._id) === polizaAnteriorId && !poliza.deletedAt
            );
            if (!coincidenciaSeleccionada) {
                return res.status(409).json({
                    success: false,
                    code: 'POLIZA_VEHICULO_DUPLICADA_CAMBIO',
                    error: 'La póliza seleccionada ya no está disponible para vincular la renovación.'
                });
            }
            polizaAnteriorRenovada = await Poliza.findOne({
                _id: coincidenciaSeleccionada._id,
                ...filtroTenant,
                deletedAt: null
            });
            if (!polizaAnteriorRenovada) {
                return res.status(409).json({
                    success: false,
                    code: 'POLIZA_VEHICULO_DUPLICADA_CAMBIO',
                    error: 'La póliza anterior ya no está disponible para vincular la renovación.'
                });
            }
            estadoAnteriorPolizaAnterior = polizaAnteriorRenovada.estado;
            yaRenovadaAnterior = polizaAnteriorRenovada.yaRenovada;
        } else if (coincidenciasVehiculo.length > 0) {
            return res.status(409).json({
                success: false,
                code: 'POLIZA_VEHICULO_DUPLICADA',
                error: 'Se encontraron pólizas con la misma serie o placas.',
                coincidencias: coincidenciasVehiculo
            });
        }

        // Si no se especifica asesorId, asignar automáticamente el del usuario que crea la póliza
        const asesorIdFinal = asesorId || (req.user._id || req.user.id);
        const fechasNormalizadas = normalizarFechasPoliza(fechas);
        const tipoPagoFinal = tipoPago || 'anual';
        let recibosIniciales = [];
        if (tipoPagoFinal !== 'anual'
            || duracionMeses > 12
            || (req.body.montoPrimerReciboManual !== undefined
                && req.body.montoPrimerReciboManual !== null)) {
            recibosIniciales = generarCalendarioRecibos(
                primaTotalFinal,
                fechasNormalizadas.inicio,
                tipoPagoFinal,
                primerPagoFinal,
                montoAbono,
                {
                    duracionMeses,
                    primaNeta: primaNetaFinal,
                    otrosServiciosContratados,
                    gastosExpedicion: gastosExpedicionFinal,
                    recargos: recargoPagoFraccionadoFinal,
                    emisionEnPrimerPago: emisionEnPrimerPago === true
                }
            );
            if (req.body.montoPrimerReciboManual !== undefined
                && req.body.montoPrimerReciboManual !== null) {
                recibosIniciales = reestructurarRecibosPorPrimerMonto(
                    recibosIniciales,
                    primaTotalFinal,
                    Number(req.body.montoPrimerReciboManual),
                    {
                        primaNeta: primaNetaFinal,
                        otrosServiciosContratados,
                        primaTotal: primaTotalFinal,
                        gastosExpedicion: gastosExpedicionFinal,
                        recargos: recargoPagoFraccionadoFinal,
                        montoAbono,
                        primerPago: primerPagoFinal,
                        emisionEnPrimerPago: emisionEnPrimerPago === true,
                        recalcularPagoNeto: true
                    }
                );
            }
            if (validarImportesRecibosConConfirmacion(
                res,
                recibosIniciales,
                primaTotalFinal,
                req.body.confirmarMontosIncoherentes === true
            )) {
                return;
            }
        }

        const clienteVinculado = await vincularOCrearCliente({
            empresaId,
            asesorId: asesorIdFinal,
            clienteNombre: cliente,
            clienteEmail,
            clienteTelefono: clienteTelefonoNormalizado || undefined,
            clienteId
        });
        const flotillaVinculada = await buscarFlotillaDeCliente({
            flotillaId: req.body.flotillaId,
            empresaId,
            clienteId: clienteVinculado.clienteId,
            tipoPoliza: tipoPolizaFinal
        });

        let proximoPago = null;
        if (fechasNormalizadas?.inicio) {
            proximoPago = calcularProximoPago(fechasNormalizadas.inicio, tipoPagoFinal);
            if (fechasNormalizadas.vencimiento && proximoPago > fechasNormalizadas.vencimiento) {
                proximoPago = fechasNormalizadas.vencimiento;
            }
        }

        nuevaPoliza = new Poliza({
            empresaId,
            asesorId: asesorIdFinal,
            polizaAnteriorId: polizaAnteriorRenovada?._id || null,
            numeroPoliza,
            cliente: clienteVinculado.nombre || cliente,
            clienteEmail: clienteVinculado.email || clienteEmail || '',
            clienteTelefono: clienteTelefonoNormalizado,
            numeroSerie: numeroSerieIngresado,
            descripcionVehiculo: descripcionVehiculoFinal,
            vehiculo: vehiculoFinal,
            placas: placasFinal,
            motor: motorFinal,
            tipoPago: tipoPagoFinal,
            conductoPago: conductoPago || '',
            esCargoAutomatico: cargoAutomatico.campos.esCargoAutomatico === true,
            datosTarjeta: cargoAutomatico.campos.esCargoAutomatico === true
                ? cryptoHelper.encrypt(cargoAutomatico.campos.datosTarjeta || '')
                : '',
            duracionMeses,
            tipoSeguro,
            tipoPoliza: tipoPolizaFinal,
            flotillaId: flotillaVinculada?._id || null,
            driveFlotillaFolderId: flotillaVinculada?.driveFolderId || null,
            unidadesFlotilla,
            cantidadUnidadesActivas: unidadesFlotilla.filter(unidad => unidad.estado === 'activa').length,
            aseguradora,
            fechas: fechasNormalizadas,
            primaTotal: primaTotalFinal,
            recibos: recibosIniciales,
            moneda,
            primaNeta: primaNetaFinal,
            otrosServiciosContratados: Number(otrosServiciosContratados) || 0,
            gastosExpedicion: gastosExpedicionFinal,
            recargoPagoFraccionado: recargoPagoFraccionadoFinal,
            iva: ivaFinal,
            emisionEnPrimerPago: emisionEnPrimerPago !== false,
            documentoDriveId,
            inciso: inciso || unidadIndividualExtraida?.inciso,
            paquete,
            montoAbono: montoAbono || null,
            primerPago: primerPagoFinal || null,
            diasAnticipacionAviso: diasAnticipacionAviso || 3,
            saldoRestante: primaTotalFinal,
            proximoPago: proximoPagoSolicitado || proximoPago,
            clienteId: clienteVinculado.clienteId,
            ...(estado !== undefined ? { estado } : {})
        });

        if (nuevaPoliza.recibos.length > 0) {
            const primerPendiente = nuevaPoliza.recibos.find(recibo =>
                recibo.estadoRecibo?.toLowerCase() === 'pendiente'
                || recibo.estado?.toLowerCase() === 'pendiente'
            );
            const reciboReferencia = primerPendiente || nuevaPoliza.recibos[0];
            if (!proximoPagoSolicitado) {
                nuevaPoliza.proximoPago = reciboReferencia.fechaVencimientoRecibo || reciboReferencia.fechaVencimiento;
            }
        }

        const polizaGuardada = await nuevaPoliza.save();
        if (polizaAnteriorRenovada) {
            const vencimientoAnterior = polizaAnteriorRenovada.fechas?.vencimiento
                ? new Date(polizaAnteriorRenovada.fechas.vencimiento)
                : null;
            polizaAnteriorRenovada.yaRenovada = true;
            polizaAnteriorRenovada.estado = vencimientoAnterior
                && !Number.isNaN(vencimientoAnterior.getTime())
                && vencimientoAnterior > new Date()
                ? 'Activa'
                : 'Renovada';
            try {
                await polizaAnteriorRenovada.save();
            } catch (error) {
                try {
                    await Poliza.deleteOne({ _id: polizaGuardada._id, ...filtroTenant });
                } catch (cleanupError) {
                    console.error('[crearPoliza] No se pudo revertir la nueva póliza tras fallar el relevo:', cleanupError);
                }
                polizaAnteriorRenovada.estado = estadoAnteriorPolizaAnterior;
                polizaAnteriorRenovada.yaRenovada = yaRenovadaAnterior;
                try {
                    await polizaAnteriorRenovada.save();
                } catch (restoreError) {
                    console.error('[crearPoliza] No se pudo restaurar el estado anterior tras fallar el relevo:', restoreError);
                }
                throw error;
            }
            return res.status(201).json({
                success: true,
                poliza: polizaGuardada,
                polizaAnterior: {
                    _id: polizaAnteriorRenovada._id,
                    numeroPoliza: polizaAnteriorRenovada.numeroPoliza,
                    estado: polizaAnteriorRenovada.estado,
                    yaRenovada: polizaAnteriorRenovada.yaRenovada
                }
            });
        }
        res.status(201).json(polizaGuardada);
    } catch (error) {
        if (polizaAnteriorRenovada) {
            polizaAnteriorRenovada.estado = estadoAnteriorPolizaAnterior;
            polizaAnteriorRenovada.yaRenovada = yaRenovadaAnterior;
        }
        console.error('Error al crear póliza:', error);
        res.status(error.statusCode || 500).json({
            error: error.statusCode ? error.message : 'Error al crear la póliza',
            details: error.statusCode ? undefined : error.message
        });
    }
};

const normalizarNumeroPolizaEmision = value => String(value ?? '').trim().toUpperCase();

const normalizarFormaPagoEmision = value => {
    const formaPago = String(value ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim()
        .toLowerCase();
    if (formaPago.includes('mens')) return 'mensual';
    if (formaPago.includes('trim')) return 'trimestral';
    if (formaPago.includes('seme')) return 'semestral';
    if (formaPago.includes('cont')) return 'contado';
    if (formaPago.includes('anual')) return 'anual';
    return '';
};

const analizarEmisionesExcel = async (buffer, nombreArchivo, mimetype) => {
    const filas = await leerFilasExcel(buffer, nombreArchivo, mimetype);
    const normalizarEncabezado = value => String(value ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, ' ')
        .trim();
    const encabezadoIndex = filas.slice(0, 25).findIndex(row =>
        row.map(normalizarEncabezado).some(value =>
            value === 'POLIZA' || value.endsWith(' POLIZA')
        )
    );
    if (encabezadoIndex < 0) throw new Error('No se encontró la columna obligatoria POLIZA.');

    const headers = filas[encabezadoIndex].map(normalizarEncabezado);
    const columnas = {
        numeroPoliza: ['POLIZA', 'NUMERO DE POLIZA', 'NO POLIZA'],
        cliente: ['NOMBRE DEL CLIENTE', 'CLIENTE', 'NOMBRE CLIENTE', 'ASEGURADO', 'NOMBRE DEL ASEGURADO'],
        clienteTelefono: ['TELEFONO', 'TELEFONO DEL CLIENTE', 'CELULAR', 'MOVIL'],
        clienteEmail: ['EMAIL', 'CORREO', 'CORREO ELECTRONICO'],
        numeroSerie: ['SERIE', 'NUMERO DE SERIE', 'NO SERIE', 'NUMERO SERIE'],
        descripcionVehiculo: ['DESCRIPCION', 'DESCRIPCION DEL VEHICULO', 'DESCRIPCION VEHICULO'],
        fechaInicio: ['VIG INICIAL', 'VIGENCIA INICIAL', 'VIGENCIA DESDE', 'INICIO VIGENCIA'],
        fechaVencimiento: ['VIG FINAL', 'VIGENCIA FINAL', 'VIGENCIA HASTA', 'FIN VIGENCIA'],
        tipoPago: ['FORMA DE PAGO', 'FORMA PAGO'],
        aseguradora: ['ASEGURADORA', 'COMPANIA'],
        primaTotal: ['P TOTAL', 'PRIMA TOTAL'],
        primaNeta: ['P NETA', 'PRIMA NETA'],
        pagoInicial: ['PAGO INICIAL', 'PRIMER PAGO'],
        gastosExpedicion: ['COSTO EMISION', 'GASTOS DE EXPEDICION'],
        tipoSeguro: ['TIPO DE SEGURO', 'TIPO SEGURO']
    };
    const indices = Object.fromEntries(Object.entries(columnas).map(([key, aliases]) => {
        const normalizedAliases = aliases.map(normalizarEncabezado);
        let index = headers.findIndex(header => normalizedAliases.includes(header));
        if (index < 0) {
            index = headers.findIndex(header => normalizedAliases.some(alias => header.includes(alias)));
        }
        return [key, index];
    }));
    if (indices.numeroPoliza < 0) throw new Error('El Excel debe incluir la columna POLIZA.');

    const texto = value => value == null ? '' : String(value).trim();
    const leer = (row, key) => indices[key] < 0 ? '' : row[indices[key]];
    const convertirImporte = value => {
        if (typeof value === 'number') return Number.isFinite(value) ? value : null;
        const valueText = String(value ?? '').trim();
        if (!valueText) return null;
        const parsed = Number(valueText.replace(/[$,\s]/g, ''));
        return Number.isFinite(parsed) ? parsed : null;
    };
    const convertirFecha = value => {
        if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
        if (typeof value === 'number') {
            return convertirNumeroSerialExcel(value);
        }
        const valueText = texto(value);
        const localDate = valueText.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
        if (localDate) return new Date(Number(localDate[3]), Number(localDate[2]) - 1, Number(localDate[1]), 12);
        const isoDate = valueText.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
        if (isoDate) return new Date(Number(isoDate[1]), Number(isoDate[2]) - 1, Number(isoDate[3]), 12);
        const parsed = new Date(valueText);
        return valueText && !Number.isNaN(parsed.getTime()) ? parsed : null;
    };
    const fechaComoTexto = value => value instanceof Date && !Number.isNaN(value.getTime())
        ? `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`
        : '';
    const normalizarTipoSeguro = value => {
        const tipo = normalizarEncabezado(value);
        if (tipo.includes('VIDA')) return 'Vida';
        if (tipo.includes('GASTOS MEDICOS')) return 'Gastos Médicos';
        if (tipo.includes('DANOS')) return 'Daños';
        return 'Vehicular';
    };

    const grupos = new Map();
    for (const row of filas.slice(encabezadoIndex + 1)) {
        const numeroPoliza = texto(leer(row, 'numeroPoliza'));
        const clave = normalizarNumeroPolizaEmision(numeroPoliza);
        if (!clave) continue;

        const datos = {
            numeroPoliza,
            cliente: texto(leer(row, 'cliente')),
            clienteTelefono: texto(leer(row, 'clienteTelefono')),
            clienteEmail: texto(leer(row, 'clienteEmail')),
            numeroSerie: texto(leer(row, 'numeroSerie')),
            descripcionVehiculo: texto(leer(row, 'descripcionVehiculo')),
            fechaInicio: fechaComoTexto(convertirFecha(leer(row, 'fechaInicio'))),
            fechaVencimiento: fechaComoTexto(convertirFecha(leer(row, 'fechaVencimiento'))),
            tipoPago: normalizarFormaPagoEmision(leer(row, 'tipoPago')),
            aseguradora: texto(leer(row, 'aseguradora')),
            primaTotal: convertirImporte(leer(row, 'primaTotal')),
            primaNeta: convertirImporte(leer(row, 'primaNeta')),
            pagoInicial: convertirImporte(leer(row, 'pagoInicial')),
            gastosExpedicion: convertirImporte(leer(row, 'gastosExpedicion')),
            tipoSeguro: normalizarTipoSeguro(leer(row, 'tipoSeguro'))
        };
        if (!grupos.has(clave)) grupos.set(clave, datos);
        else {
            const grupo = grupos.get(clave);
            Object.entries(datos).forEach(([campo, valor]) => {
                if ((grupo[campo] === '' || grupo[campo] == null) && valor !== '' && valor != null) {
                    grupo[campo] = valor;
                } else if (['pagoInicial', 'primaTotal'].includes(campo)
                    && !(Number(grupo[campo]) > 0) && Number(valor) > 0) {
                    grupo[campo] = valor;
                }
            });
        }
    }
    if (!grupos.size) throw new Error('No se encontraron filas con número de póliza.');
    return Array.from(grupos.values());
};

const obtenerCamposFaltantesEmision = fila => {
    const camposFaltantes = [];
    const tipoPago = normalizarFormaPagoEmision(fila.tipoPago);
    const pagoUnico = ['anual', 'contado'].includes(tipoPago) && Number(fila.primaTotal) > 0;
    if (!String(fila.cliente || '').trim()) camposFaltantes.push('Asegurado');
    if (!pagoUnico && !(Number(fila.pagoInicial) > 0)) camposFaltantes.push('Pago inicial');
    if (!(Number(fila.primaTotal) > 0)) camposFaltantes.push('Prima total');
    if (!tipoPago) camposFaltantes.push('Forma de pago');
    if (!normalizarFechaLocal(fila.fechaInicio)) camposFaltantes.push('Inicio vigencia');
    return camposFaltantes;
};

const fechaEmisionComoTexto = value => {
    if (!value) return '';
    const fecha = normalizarFechaLocal(value);
    return fecha
        ? `${fecha.getFullYear()}-${String(fecha.getMonth() + 1).padStart(2, '0')}-${String(fecha.getDate()).padStart(2, '0')}`
        : '';
};

const previsualizarEmisionesExcel = async (req, res) => {
    try {
        const empresaId = req.user?.empresaId || req.tenantFilter?.empresaId;
        if (!empresaId) return res.status(403).json({ ok: false, error: 'No se pudo determinar la empresa.' });
        if (!req.file?.buffer) {
            return res.status(400).json({ ok: false, error: 'Selecciona un archivo Excel .xlsx o CSV.' });
        }

        let filas;
        try {
            filas = await analizarEmisionesExcel(req.file.buffer, req.file.originalname, req.file.mimetype);
        } catch (error) {
            return res.status(400).json({ ok: false, error: error.message });
        }
        const numerosNormalizados = filas.map(fila => normalizarNumeroPolizaEmision(fila.numeroPoliza));
        const polizasExistentes = await Poliza.aggregate([
            {
                $match: {
                    empresaId: new mongoose.Types.ObjectId(String(empresaId)),
                    deletedAt: null
                }
            },
            {
                $addFields: {
                    _numeroPolizaNormalizado: {
                        $toUpper: { $trim: { input: { $ifNull: ['$numeroPoliza', ''] } } }
                    }
                }
            },
            { $match: { _numeroPolizaNormalizado: { $in: numerosNormalizados } } },
            {
                $project: {
                    _id: 1,
                    numeroPoliza: 1,
                    _numeroPolizaNormalizado: 1,
                    cliente: 1,
                    clienteTelefono: 1,
                    clienteEmail: 1,
                    tipoPago: 1,
                    primerPago: 1,
                    primaTotal: 1,
                    primaNeta: 1,
                    aseguradora: 1,
                    tipoSeguro: 1,
                    numeroSerie: 1,
                    descripcionVehiculo: 1,
                    fechas: 1,
                    gastosExpedicion: 1
                }
            }
        ]);
        const existentesPorNumero = new Map(polizasExistentes.map(poliza => [
            poliza._numeroPolizaNormalizado,
            poliza
        ]));
        const filasResultado = filas.map(fila => {
            const existente = existentesPorNumero.get(normalizarNumeroPolizaEmision(fila.numeroPoliza));
            const esNueva = !existente;
            const datosFila = existente ? {
                ...fila,
                cliente: fila.cliente || existente.cliente || '',
                clienteTelefono: fila.clienteTelefono || existente.clienteTelefono || '',
                clienteEmail: fila.clienteEmail || existente.clienteEmail || '',
                tipoPago: fila.tipoPago || existente.tipoPago || '',
                pagoInicial: fila.pagoInicial ?? existente.primerPago ?? null,
                primaTotal: fila.primaTotal ?? existente.primaTotal ?? null,
                primaNeta: fila.primaNeta ?? existente.primaNeta ?? 0,
                aseguradora: fila.aseguradora || existente.aseguradora || '',
                tipoSeguro: fila.tipoSeguro || existente.tipoSeguro || 'Vehicular',
                numeroSerie: fila.numeroSerie || existente.numeroSerie || '',
                descripcionVehiculo: fila.descripcionVehiculo || existente.descripcionVehiculo || '',
                fechaInicio: fila.fechaInicio || fechaEmisionComoTexto(existente.fechas?.inicio),
                fechaVencimiento: fila.fechaVencimiento || fechaEmisionComoTexto(existente.fechas?.vencimiento),
                gastosExpedicion: fila.gastosExpedicion ?? existente.gastosExpedicion ?? 0
            } : fila;
            const camposFaltantes = esNueva ? obtenerCamposFaltantesEmision(datosFila) : [];
            return {
                ...datosFila,
                ...(existente ? { _id: existente._id } : {}),
                esNueva,
                incompleta: esNueva && camposFaltantes.length > 0,
                camposFaltantes
            };
        });
        const nuevas = filasResultado.filter(fila => fila.esNueva);
        res.json({
            ok: true,
            resumen: {
                total: filasResultado.length,
                nuevasCompletas: nuevas.filter(fila => !fila.incompleta).length,
                nuevasIncompletas: nuevas.filter(fila => fila.incompleta).length,
                existentes: filasResultado.length - nuevas.length
            },
            filas: filasResultado
        });
    } catch (error) {
        console.error('[previsualizarEmisionesExcel] Error:', error);
        res.status(error.statusCode || 500).json({
            ok: false,
            error: error.statusCode ? error.message : 'No se pudo previsualizar el archivo de emisiones.'
        });
    }
};

const confirmarEmisionesExcel = async (req, res) => {
    try {
        const empresaId = req.user?.empresaId || req.tenantFilter?.empresaId;
        const asesorId = req.user?._id || req.user?.id;
        const polizas = req.body?.polizas;
        if (!empresaId || !asesorId) {
            return res.status(403).json({ ok: false, error: 'No se pudo determinar la empresa o el asesor.' });
        }
        if (!Array.isArray(polizas) || polizas.length === 0 || polizas.length > 1000) {
            return res.status(400).json({ ok: false, error: 'Selecciona al menos una póliza y no excedas 1000 registros.' });
        }

        const clavesPoliza = polizas
            .map(fila => normalizarNumeroPolizaEmision(fila?.numeroPoliza))
            .filter(Boolean);
        const polizasYaExistentes = await Poliza.aggregate([
            {
                $match: {
                    empresaId: new mongoose.Types.ObjectId(String(empresaId)),
                    deletedAt: null
                }
            },
            {
                $addFields: {
                    _numeroPolizaNormalizado: {
                        $toUpper: { $trim: { input: { $ifNull: ['$numeroPoliza', ''] } } }
                    }
                }
            },
            { $match: { _numeroPolizaNormalizado: { $in: clavesPoliza } } },
            { $project: { _numeroPolizaNormalizado: 1 } }
        ]);
        const clavesExistentes = new Set(polizasYaExistentes.map(poliza => poliza._numeroPolizaNormalizado));
        const validaciones = [];
        const numeros = new Set();
        for (const [indice, fila] of polizas.entries()) {
            const clave = normalizarNumeroPolizaEmision(fila?.numeroPoliza);
            if (!clave) validaciones.push(`Fila ${indice + 1}: falta el número de póliza.`);
            else if (numeros.has(clave)) validaciones.push(`Fila ${indice + 1}: el número de póliza está duplicado.`);
            numeros.add(clave);
            if (!clavesExistentes.has(clave)) {
                const faltantes = obtenerCamposFaltantesEmision({
                    ...fila,
                    tipoPago: fila?.tipoPago || fila?.formaPago,
                    pagoInicial: fila?.pagoInicial ?? fila?.primerPago
                });
                if (faltantes.length) validaciones.push(`Fila ${indice + 1}: falta ${faltantes.join(', ')}.`);
                if (!String(fila?.cliente || '').trim()) validaciones.push(`Fila ${indice + 1}: falta el asegurado.`);
            }
        }
        if (validaciones.length) {
            return res.status(400).json({ ok: false, error: 'Corrige las filas incompletas antes de confirmar.', errores: validaciones });
        }

        let creadas = 0;
        let actualizadas = 0;
        let recibosCreados = 0;
        const errores = [];
        for (const fila of polizas) {
            try {
                const numeroPoliza = String(fila.numeroPoliza).trim();
                const numeroEscapado = numeroPoliza.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                let poliza = await Poliza.findOne({
                    empresaId,
                    deletedAt: null,
                    numeroPoliza: { $regex: new RegExp(`^\\s*${numeroEscapado}\\s*$`, 'i') }
                });
                const esNueva = !poliza;
                const clienteNombre = String(fila.cliente || poliza?.cliente || '').trim();
                if (!clienteNombre) throw new Error('Falta el nombre del asegurado.');
                const clienteVinculado = await vincularOCrearCliente({
                    empresaId,
                    asesorId,
                    clienteNombre,
                    clienteEmail: String(fila.clienteEmail || poliza?.clienteEmail || '').trim(),
                    clienteTelefono: String(fila.clienteTelefono || poliza?.clienteTelefono || '').trim()
                });
                const tipoPago = normalizarFormaPagoEmision(fila.tipoPago || fila.formaPago || poliza?.tipoPago);
                const primaTotal = Number(fila.primaTotal ?? poliza?.primaTotal);
                const pagoInicial = Number(fila.pagoInicial ?? fila.primerPago ?? poliza?.primerPago);
                const inicio = normalizarFechaLocal(fila.fechaInicio || fila.fechas?.inicio || poliza?.fechas?.inicio);
                const vencimientoImportado = normalizarFechaLocal(fila.fechaVencimiento || fila.fechas?.vencimiento);
                const fechas = {
                    inicio: inicio || poliza?.fechas?.inicio,
                    vencimiento: vencimientoImportado || poliza?.fechas?.vencimiento
                        || sumarMesesSeguro(inicio, 12)
                };
                const cambioPlanExistente = Boolean(poliza) && (
                    Number(poliza.primaTotal) !== primaTotal
                    || Number(poliza.primerPago) !== pagoInicial
                    || poliza.tipoPago !== tipoPago
                    || new Date(poliza.fechas?.inicio || 0).getTime() !== new Date(fechas.inicio).getTime()
                );
                const datos = {
                    asesorId: poliza?.asesorId || asesorId,
                    cliente: clienteVinculado.nombre || clienteNombre,
                    clienteId: clienteVinculado.clienteId,
                    clienteTelefono: String(fila.clienteTelefono || poliza?.clienteTelefono || '').trim(),
                    clienteEmail: String(fila.clienteEmail || poliza?.clienteEmail || '').trim(),
                    numeroSerie: String(fila.numeroSerie || poliza?.numeroSerie || '').trim(),
                    descripcionVehiculo: String(fila.descripcionVehiculo || poliza?.descripcionVehiculo || '').trim(),
                    aseguradora: String(fila.aseguradora || poliza?.aseguradora || '').trim() || 'Sin especificar',
                    tipoPago,
                    tipoSeguro: ['Vida', 'Gastos Médicos', 'Daños', 'Vehicular'].includes(fila.tipoSeguro)
                        ? fila.tipoSeguro
                        : poliza?.tipoSeguro || 'Vehicular',
                    fechas,
                    primaTotal,
                    primaNeta: Number(fila.primaNeta ?? poliza?.primaNeta) || 0,
                    primerPago: pagoInicial,
                    gastosExpedicion: Number(fila.gastosExpedicion ?? poliza?.gastosExpedicion) || 0,
                    estado: poliza?.estado || 'Activa'
                };

                if (!poliza) {
                    poliza = new Poliza({
                        empresaId,
                        asesorNombre: req.user?.username || req.user?.nombre || 'General',
                        numeroPoliza,
                        ...datos,
                        recibos: [],
                        pagos: [],
                        saldoRestante: primaTotal,
                        estadoPago: 'pendiente'
                    });
                } else {
                    Object.assign(poliza, datos);
                }

                if (!Array.isArray(poliza.recibos) || poliza.recibos.length === 0) {
                    poliza.recibos = generarCalendarioRecibos(
                        primaTotal,
                        fechas.inicio,
                        tipoPago,
                        pagoInicial,
                        poliza.montoAbono,
                        {
                            duracionMeses: poliza.duracionMeses || 12,
                            primaNeta: datos.primaNeta,
                            otrosServiciosContratados: poliza.otrosServiciosContratados || 0,
                            gastosExpedicion: datos.gastosExpedicion,
                            emisionEnPrimerPago: poliza.emisionEnPrimerPago === true
                        }
                    );
                    recibosCreados += poliza.recibos.length;
                    const recibosPendientes = poliza.recibos.filter(recibo => !esReciboPagado(recibo));
                    poliza.saldoRestante = Number(recibosPendientes
                        .reduce((total, recibo) => total + (Number(recibo.montoRecibo) || 0), 0)
                        .toFixed(2));
                    poliza.estadoPago = poliza.saldoRestante === 0 ? 'pagado_completo' : 'al_corriente';
                    poliza.proximoPago = recibosPendientes[0]?.fechaVencimientoRecibo || null;
                } else if (cambioPlanExistente) {
                    poliza.recibos = regenerarRecibosPendientes({
                        recibosActuales: poliza.recibos,
                        primaTotal,
                        fechaInicio: fechas.inicio,
                        tipoPago,
                        duracionMeses: poliza.duracionMeses || 12,
                        primerPago: pagoInicial,
                        montoAbono: poliza.montoAbono,
                        primaNeta: datos.primaNeta,
                        otrosServiciosContratados: poliza.otrosServiciosContratados || 0,
                        gastosExpedicion: datos.gastosExpedicion,
                        emisionEnPrimerPago: poliza.emisionEnPrimerPago === true
                    });
                    const recibosPendientes = poliza.recibos.filter(recibo => !esReciboPagado(recibo));
                    poliza.saldoRestante = Number(recibosPendientes
                        .reduce((total, recibo) => total + (Number(recibo.montoRecibo) || 0), 0)
                        .toFixed(2));
                    poliza.estadoPago = poliza.saldoRestante === 0 ? 'pagado_completo' : 'al_corriente';
                    poliza.proximoPago = recibosPendientes[0]?.fechaVencimientoRecibo || null;
                }
                await poliza.save();
                if (esNueva) creadas += 1;
                else actualizadas += 1;
            } catch (error) {
                errores.push({ numeroPoliza: fila.numeroPoliza, error: error.message });
            }
        }
        res.json({
            ok: true,
            creadas,
            actualizadas,
            recibosCreados,
            procesadas: creadas + actualizadas,
            errores
        });
    } catch (error) {
        console.error('[confirmarEmisionesExcel] Error:', error);
        res.status(500).json({ ok: false, error: 'No se pudo confirmar la importación de emisiones.', details: error.message });
    }
};

const importarPolizasExcel = async (req, res) => {
    try {
        const empresaId = req.user?.empresaId || req.tenantFilter?.empresaId;
        const asesorId = req.user?._id || req.user?.id;
        if (!empresaId || !asesorId) {
            return res.status(403).json({ success: false, error: 'No se pudo determinar la empresa o el asesor.' });
        }
        if (!req.file?.buffer) {
            return res.status(400).json({ success: false, error: 'Selecciona un archivo Excel .xlsx o un CSV.' });
        }

        const filas = await leerFilasExcel(req.file.buffer, req.file.originalname, req.file.mimetype);
        const normalizarEncabezado = value => String(value ?? '')
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toUpperCase()
            .replace(/[^A-Z0-9]+/g, ' ')
            .trim();
        const encabezadoIndex = filas.slice(0, 25).findIndex(row => {
            const headers = row.map(normalizarEncabezado);
            return headers.some(value => value === 'POLIZA' || value.endsWith(' POLIZA'));
        });
        if (encabezadoIndex < 0) {
            return res.status(400).json({ success: false, error: 'No se encontró la columna obligatoria POLIZA.' });
        }

        const encabezadosOriginales = filas[encabezadoIndex].map(value => String(value ?? ''));
        const headers = encabezadosOriginales.map(normalizarEncabezado);
        const tieneFechaVencimientoCobranza = headers.some(header =>
            header.includes('FECHA LIMITE') || header === 'FECHA VENCIMIENTO'
        );
        const tieneIndicadorPago = headers.some(header =>
            ['FECHA PAGO', 'FECHA DE PAGO', 'FECHA LIQUIDACION', 'PAGADO'].includes(header)
        );
        const esCobranza = headers.some(header => header.includes('RECIBO'))
            || headers.some(header => header.includes('FECHA LIMITE'))
            || tieneIndicadorPago
            || (tieneFechaVencimientoCobranza
                && (headers.some(header => header.includes('PERIODO')) || headers.includes('ESTATUS')));
        const columnas = {
            numeroPoliza: ['POLIZA', 'NUMERO DE POLIZA', 'NO POLIZA'],
            socio: ['AGENTE', 'SOCIO', 'ASESOR', 'NOMBRE DEL ASESOR'],
            tipoEmision: ['N/R', 'NR'],
            cliente: ['NOMBRE DEL CLIENTE', 'CLIENTE', 'NOMBRE CLIENTE'],
            telefono: ['TELEFONO', 'TELEFONO DEL CLIENTE', 'CELULAR', 'MOVIL'],
            email: ['EMAIL', 'CORREO', 'CORREO ELECTRONICO'],
            numeroSerie: ['SERIE', 'NUMERO DE SERIE', 'NO SERIE', 'NUMERO SERIE'],
            descripcionVehiculo: ['DESCRIPCION', 'DESCRIPCION DEL VEHICULO', 'DESCRIPCION VEHICULO'],
            inicio: ['VIG INICIAL', 'VIGENCIA INICIAL', 'VIGENCIA DESDE'],
            vencimiento: ['VIG FINAL', 'VIGENCIA FINAL', 'VIGENCIA HASTA'],
            tipoPago: ['FORMA DE PAGO', 'FORMA PAGO'],
            aseguradora: ['ASEGURADORA', 'COMPANIA'],
            primaTotal: ['P TOTAL', 'PRIMA TOTAL'],
            primaNeta: ['P NETA', 'PRIMA NETA'],
            primerPago: ['PRIMER PAGO'],
            gastosExpedicion: ['COSTO EMISION', 'COSTO EMISIÓN', 'GASTOS DE EXPEDICION', 'GASTOS DE EXPEDICIÓN'],
            numeroRecibo: ['RECIBO', 'NO RECIBO', 'NUMERO DE RECIBO'],
            fechaLimite: ['FECHA LIMITE DE PAGO', 'FECHA LIMITE PAGO', 'FECHA VENCIMIENTO', 'FECHA VENCIMIENTO RECIBO', 'VENCIMIENTO RECIBO'],
            estatus: ['ESTATUS', 'ESTADO', 'ESTATUS RECIBO'],
            tipoSeguro: ['TIPO DE SEGURO', 'TIPO SEGURO'],
            periodo: ['PERIODO COBERTURA', 'PERIODO'],
            fechaPago: ['FECHA DE PAGO', 'FECHA PAGO'],
            fechaLiquidacion: ['FECHA LIQUIDACION'],
            pagado: ['PAGADO']
        };
        const buscarColumna = aliases => {
            const normalizedAliases = aliases.map(normalizarEncabezado);
            let index = headers.findIndex(header => normalizedAliases.includes(header));
            if (index < 0) {
                index = headers.findIndex(header => normalizedAliases.some(alias => header.includes(alias)));
            }
            return index;
        };
        const indices = Object.fromEntries(Object.entries(columnas).map(([key, aliases]) => [key, buscarColumna(aliases)]));
        if (indices.numeroPoliza < 0) {
            return res.status(400).json({ success: false, error: 'El Excel debe incluir la columna POLIZA.' });
        }

        const texto = value => value == null ? '' : String(value).trim();
        const leer = (row, key) => indices[key] < 0 ? '' : row[indices[key]];
        const getCol = (obj, colName) => {
            const key = Object.keys(obj).find(k => k.trim().toUpperCase() === colName.trim().toUpperCase());
            return key ? obj[key] : undefined;
        };
        const convertirImporte = value => {
            if (typeof value === 'number') return Number.isFinite(value) ? value : null;
            const valueText = String(value ?? '').trim();
            if (!valueText) return null;
            const parsed = Number(valueText.replace(/[$,\s]/g, ''));
            return Number.isFinite(parsed) ? parsed : null;
        };
        const convertirFecha = value => {
            if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
            if (typeof value === 'number') {
                return convertirNumeroSerialExcel(value);
            }
            const valueText = texto(value);
            const localDate = valueText.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
            if (localDate) return new Date(Number(localDate[3]), Number(localDate[2]) - 1, Number(localDate[1]), 12);
            const isoDate = valueText.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
            if (isoDate) return new Date(Number(isoDate[1]), Number(isoDate[2]) - 1, Number(isoDate[3]), 12);
            const parsed = new Date(valueText);
            return valueText && !Number.isNaN(parsed.getTime()) ? parsed : null;
        };
        const normalizarFormaPago = value => {
            const forma = normalizarEncabezado(value);
            if (forma.includes('MENS')) return 'mensual';
            if (forma.includes('TRIM')) return 'trimestral';
            if (forma.includes('SEME')) return 'semestral';
            return 'anual';
        };
        const normalizarTipoSeguro = value => {
            const tipo = normalizarEncabezado(value);
            if (tipo.includes('VIDA')) return 'Vida';
            if (tipo.includes('GASTOS MEDICOS')) return 'Gastos Médicos';
            if (tipo.includes('DANOS')) return 'Daños';
            return 'Vehicular';
        };
        const normalizarEstadoPoliza = value => {
            const estado = normalizarEncabezado(value);
            const estadosValidos = {
                ACTIVA: 'Activa',
                'POR VENCER': 'Por Vencer',
                VENCIDA: 'Vencida',
                CANCELADA: 'Cancelada',
                RENOVADA: 'Renovada',
                'PENDIENTE RENOVACION': 'PendienteRenovacion',
                'PENDIENTE DE RENOVACION': 'PendienteRenovacion',
                PENDIENTERENOVACION: 'PendienteRenovacion',
                'EN RENOVACION': 'PendienteRenovacion'
            };
            return estadosValidos[estado] || null;
        };

        const grupos = new Map();
        for (const row of filas.slice(encabezadoIndex + 1)) {
            const numeroPoliza = texto(leer(row, 'numeroPoliza'));
            if (!numeroPoliza) continue;
            const clavePoliza = numeroPoliza.toLocaleUpperCase();
            if (!grupos.has(clavePoliza)) {
                grupos.set(clavePoliza, { numeroPoliza, datos: {}, recibos: [] });
            }
            const grupo = grupos.get(clavePoliza);
            const primeraFila = Object.fromEntries(encabezadosOriginales.map((header, index) => [header, row[index]]));
            const primaTotalExcel = convertirImporte(getCol(primeraFila, 'P TOTAL'))
                ?? convertirImporte(getCol(primeraFila, 'PRIMA TOTAL'))
                ?? convertirImporte(leer(row, 'primaTotal'));
            const primaNetaExcel = convertirImporte(getCol(primeraFila, 'P NETA'))
                ?? convertirImporte(getCol(primeraFila, 'PRIMA NETA'))
                ?? convertirImporte(leer(row, 'primaNeta'));
            const prima = primaTotalExcel;
            const datosFila = {
                socio: texto(leer(row, 'socio')),
                cliente: texto(leer(row, 'cliente')),
                telefono: texto(leer(row, 'telefono')),
                email: texto(leer(row, 'email')),
                numeroSerie: texto(leer(row, 'numeroSerie')),
                descripcionVehiculo: texto(leer(row, 'descripcionVehiculo')),
                inicio: convertirFecha(leer(row, 'inicio')),
                vencimiento: convertirFecha(leer(row, 'vencimiento')),
                tipoPago: texto(leer(row, 'tipoPago')),
                tipoEmision: texto(leer(row, 'tipoEmision')),
                aseguradora: texto(leer(row, 'aseguradora')),
                estado: texto(leer(row, 'estatus')),
                primaTotal: primaTotalExcel,
                primaNeta: primaNetaExcel,
                primerPago: convertirImporte(leer(row, 'primerPago')),
                gastosExpedicion: convertirImporte(leer(row, 'gastosExpedicion')),
                tipoSeguro: texto(leer(row, 'tipoSeguro'))
            };
            for (const [key, value] of Object.entries(datosFila)) {
                if ((value instanceof Date && !Number.isNaN(value.getTime())) || (value !== '' && value != null)) {
                    if (grupo.datos[key] == null || grupo.datos[key] === '') grupo.datos[key] = value;
                }
            }

            const numeroRecibo = texto(leer(row, 'numeroRecibo'));
            const fechaVencimientoImportada = convertirFecha(leer(row, 'fechaLimite'));
            const fechaVencimientoRecibo = fechaVencimientoImportada || datosFila.inicio;
            if (esCobranza && (
                numeroRecibo
                || leer(row, 'fechaLimite')
                || leer(row, 'periodo')
                || leer(row, 'fechaPago')
                || leer(row, 'fechaLiquidacion')
                || leer(row, 'pagado')
            )) {
                const fechaPago = convertirFecha(leer(row, 'fechaPago')) || convertirFecha(leer(row, 'fechaLiquidacion'));
                const estatus = normalizarEncabezado(leer(row, 'estatus'));
                const valorPagado = normalizarEncabezado(leer(row, 'pagado'));
                const indicadorPagado = ['SI', 'S', 'TRUE', 'VERDADERO', '1', 'X', 'PAGADO', 'LIQUIDADO', 'COBRADO']
                    .includes(valorPagado);
                const tienePago = Boolean(fechaPago)
                    || indicadorPagado
                    || ['PAGADO', 'LIQUIDADO', 'COBRADO'].some(estado => estatus.includes(estado));
                const hoy = new Date();
                hoy.setHours(0, 0, 0, 0);
                const vencimientoLimpio = fechaVencimientoImportada
                    ? new Date(fechaVencimientoImportada)
                    : null;
                if (vencimientoLimpio) vencimientoLimpio.setHours(0, 0, 0, 0);
                grupo.recibos.push({
                    numeroRecibo: numeroRecibo || `REC-${grupo.recibos.length + 1}`,
                    montoRecibo: prima ?? 0,
                    fechaVencimientoRecibo,
                    fechaPago: fechaPago || (tienePago ? new Date() : null),
                    estadoRecibo: tienePago
                        ? 'pagado'
                        : vencimientoLimpio && vencimientoLimpio < hoy
                            ? 'atrasado'
                            : 'pendiente',
                    periodoCobertura: texto(leer(row, 'periodo'))
                });
            }
        }

        if (!grupos.size) {
            return res.status(400).json({ success: false, error: 'No se encontraron filas con número de póliza.' });
        }

        let creadas = 0;
        let actualizadas = 0;
        let sinCambios = 0;
        let omitidasPorDuplicado = 0;
        const errores = [];
        for (const grupo of grupos.values()) {
            const numeroPoliza = grupo.numeroPoliza;
            try {
                const numeroPolizaTrim = numeroPoliza.trim();
                const filtroPoliza = { empresaId, numeroPoliza: numeroPolizaTrim, deletedAt: null };
                let poliza = await Poliza.findOne(filtroPoliza);
                const cambiosImportados = {};
                if (poliza) {
                    for (const campo of ['numeroSerie', 'descripcionVehiculo', 'primerPago', 'gastosExpedicion']) {
                        const valorImportado = grupo.datos[campo];
                        if (valorImportado != null && valorImportado !== '' && valorImportado !== poliza[campo]) {
                            cambiosImportados[campo] = valorImportado;
                            poliza[campo] = valorImportado;
                        }
                    }
                }
                const primaTotal = Number(poliza?.primaTotal) > 0
                    ? poliza.primaTotal
                    : grupo.datos.primaTotal
                        ?? (grupo.recibos.reduce((total, recibo) => total + recibo.montoRecibo, 0));
                const fechas = {
                    inicio: grupo.datos.inicio || poliza?.fechas?.inicio,
                    vencimiento: grupo.datos.vencimiento || poliza?.fechas?.vencimiento
                };
                const cliente = poliza?.cliente || grupo.datos.cliente;
                if (!cliente || (!poliza && (!fechas.inicio || !fechas.vencimiento || primaTotal == null))) {
                    throw new Error('Faltan cliente, vigencias o prima total.');
                }

                const nRTieneRenovacion = normalizarEncabezado(grupo.datos.tipoEmision)
                    .split(' ')
                    .includes('RENOVACION');
                const estadoExcel = normalizarEstadoPoliza(grupo.datos.estado);
                if (!esCobranza && !nRTieneRenovacion && grupo.datos.estado && !estadoExcel) {
                    throw new Error(`Estatus de póliza no reconocido: "${grupo.datos.estado}".`);
                }
                const estadoImportado = esCobranza
                    ? null
                    : nRTieneRenovacion
                        ? 'PendienteRenovacion'
                        : estadoExcel;

                const nombreCliente = cliente.trim();
                const nombreEscapado = nombreCliente.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                let clienteDoc = await Cliente.findOne({
                    empresaId,
                    deletedAt: null,
                    nombre: { $regex: new RegExp(`^${nombreEscapado}$`, 'i') }
                });
                if (!clienteDoc) {
                    clienteDoc = new Cliente({
                        empresaId,
                        asesorId,
                        nombre: nombreCliente,
                        telefono: grupo.datos.telefono || '',
                        email: grupo.datos.email || '',
                        origen: 'Importación Excel'
                    });
                    await clienteDoc.save();
                } else {
                    if (!clienteDoc.telefono && grupo.datos.telefono) clienteDoc.telefono = grupo.datos.telefono;
                    if (!clienteDoc.email && grupo.datos.email) clienteDoc.email = grupo.datos.email;
                    if (!clienteDoc.asesorId) clienteDoc.asesorId = asesorId;
                    await clienteDoc.save();
                }

                const socioExcel = grupo.datos.socio;
                let asesorPolizaId = asesorId;
                if (socioExcel) {
                    const socioEscapado = socioExcel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                    const filtroSocio = {
                        empresaId,
                        isDeleted: { $ne: true },
                        $or: [
                            { username: { $regex: new RegExp(`^${socioEscapado}$`, 'i') } },
                            { nombre: { $regex: new RegExp(`^${socioEscapado}$`, 'i') } }
                        ]
                    };
                    let usuarioSocio = await Usuario.findOne(filtroSocio).select('_id username nombre');

                    if (!usuarioSocio) {
                        const usernameBase = socioExcel.toLowerCase()
                            .normalize('NFD')
                            .replace(/[\u0300-\u036f]/g, '')
                            .replace(/[^a-z0-9]/g, '') || 'asesor';
                        let username = usernameBase;
                        let sufijo = 2;
                        while (await Usuario.exists({ empresaId, username })) {
                            username = `${usernameBase}${sufijo++}`;
                        }

                        usuarioSocio = new Usuario({
                            empresaId,
                            username,
                            nombre: socioExcel,
                            password: crypto.randomBytes(32).toString('hex'),
                            role: 'asesor',
                            estado: 'pendiente',
                            permisos: ['dashboard', 'agenda', 'cotizaciones', 'pagos']
                        });
                        try {
                            await usuarioSocio.save();
                        } catch (error) {
                            if (error.code !== 11000) throw error;
                            usuarioSocio = await Usuario.findOne(filtroSocio).select('_id username nombre');
                            if (!usuarioSocio) throw error;
                        }
                    }

                    asesorPolizaId = usuarioSocio._id;
                }
                const nombreAsesorFallback = req.user?.username || req.user?.nombre || 'General';

                const esNueva = !poliza;
                if (!poliza) {
                    poliza = new Poliza({
                        empresaId,
                        asesorId: asesorPolizaId,
                        asesorNombre: socioExcel || nombreAsesorFallback,
                        numeroPoliza: numeroPolizaTrim,
                        cliente: clienteDoc.nombre,
                        clienteId: clienteDoc._id,
                        clienteTelefono: grupo.datos.telefono || clienteDoc.telefono || '',
                        clienteEmail: grupo.datos.email || clienteDoc.email || '',
                        numeroSerie: grupo.datos.numeroSerie || '',
                        descripcionVehiculo: grupo.datos.descripcionVehiculo || '',
                        tipoSeguro: normalizarTipoSeguro(grupo.datos.tipoSeguro),
                        aseguradora: grupo.datos.aseguradora || 'Sin especificar',
                        tipoPago: normalizarFormaPago(grupo.datos.tipoPago),
                        fechas,
                        primaTotal,
                        primaNeta: grupo.datos.primaNeta ?? 0,
                        primerPago: grupo.datos.primerPago ?? 0,
                        gastosExpedicion: grupo.datos.gastosExpedicion ?? 0,
                        estado: estadoImportado || 'Activa',
                        saldoRestante: primaTotal,
                        pagos: [],
                        recibos: []
                    });
                } else {
                    poliza.asesorId = asesorPolizaId;
                    poliza.asesorNombre = socioExcel || nombreAsesorFallback;
                    if (estadoImportado) poliza.estado = estadoImportado;
                    poliza.cliente = poliza.cliente || clienteDoc.nombre;
                    poliza.clienteId = poliza.clienteId || clienteDoc._id;
                    poliza.clienteTelefono = poliza.clienteTelefono || clienteDoc.telefono || grupo.datos.telefono || '';
                    poliza.clienteEmail = poliza.clienteEmail || clienteDoc.email || grupo.datos.email || '';
                    poliza.aseguradora = poliza.aseguradora || grupo.datos.aseguradora || 'Sin especificar';
                    poliza.tipoPago = poliza.tipoPago || (grupo.datos.tipoPago ? normalizarFormaPago(grupo.datos.tipoPago) : 'anual');
                    poliza.tipoSeguro = poliza.tipoSeguro || (grupo.datos.tipoSeguro
                        ? normalizarTipoSeguro(grupo.datos.tipoSeguro)
                        : 'Vehicular');
                    poliza.fechas = {
                        inicio: poliza.fechas?.inicio || fechas.inicio,
                        vencimiento: poliza.fechas?.vencimiento || fechas.vencimiento
                    };
                    poliza.primaTotal = Number(poliza.primaTotal) > 0 ? poliza.primaTotal : primaTotal;
                    poliza.primaNeta = Number(poliza.primaNeta) > 0 ? poliza.primaNeta : grupo.datos.primaNeta ?? 0;
                }

                const preservarDatosCobranza = !esNueva && !esCobranza;
                for (let index = 0; !preservarDatosCobranza && index < grupo.recibos.length; index++) {
                    const importado = grupo.recibos[index];
                    const reciboExistente = poliza.recibos.find(recibo =>
                        texto(recibo.numeroRecibo).toUpperCase() === importado.numeroRecibo.toUpperCase()
                    ) || poliza.recibos.find(recibo =>
                        Number(recibo.montoRecibo) === importado.montoRecibo
                        && recibo.fechaVencimientoRecibo
                        && importado.fechaVencimientoRecibo
                        && new Date(recibo.fechaVencimientoRecibo).toDateString() === importado.fechaVencimientoRecibo.toDateString()
                    );
                
                    let recibo = reciboExistente;
                    if (recibo) {
                        recibo.numeroRecibo = importado.numeroRecibo;
                        recibo.montoRecibo = importado.montoRecibo;
                        recibo.fechaVencimientoRecibo = importado.fechaVencimientoRecibo || fechas.inicio;
                        recibo.estadoRecibo = importado.estadoRecibo;
                        recibo.fechaPago = importado.estadoRecibo === 'pagado' ? importado.fechaPago || recibo.fechaPago || null : null;
                        if (importado.estadoRecibo !== 'pagado') recibo.metodoPago = null;
                        recibo.periodoCobertura = importado.periodoCobertura || `${index + 1}/${grupo.recibos.length}`;
                    } else {
                        poliza.recibos.push({
                            ...importado,
                            fechaVencimientoRecibo: importado.fechaVencimientoRecibo || fechas.inicio,
                            fechaPago: importado.estadoRecibo === 'pagado' ? importado.fechaPago : null,
                            periodoCobertura: importado.periodoCobertura || `${index + 1}/${grupo.recibos.length}`
                        });
                        recibo = poliza.recibos[poliza.recibos.length - 1];
                    }

                    let pagoVinculado = poliza.pagos.find(pago => pago.reciboId && String(pago.reciboId) === String(recibo._id));
                    if (importado.estadoRecibo === 'pagado') {
                        if (!pagoVinculado) {
                            pagoVinculado = poliza.pagos.find(pago =>
                                !pago.reciboId
                                && Number(pago.monto) === importado.montoRecibo
                                && pago.fechaPago
                                && importado.fechaPago
                                && new Date(pago.fechaPago).toDateString() === importado.fechaPago.toDateString()
                            );
                        }
                        if (pagoVinculado) {
                            pagoVinculado.reciboId = recibo._id;
                            pagoVinculado.monto = importado.montoRecibo;
                            pagoVinculado.estado = 'pagado';
                            pagoVinculado.fechaPago = importado.fechaPago || pagoVinculado.fechaPago || new Date();
                        } else {
                            poliza.pagos.push({
                                reciboId: recibo._id,
                                monto: importado.montoRecibo,
                                fechaPago: importado.fechaPago || new Date(),
                                metodoPago: 'importado',
                                estado: 'pagado'
                            });
                        }
                    } else if (pagoVinculado) {
                        pagoVinculado.estado = importado.estadoRecibo;
                        pagoVinculado.fechaPago = undefined;
                    }
                }

                if (esNueva || esCobranza) {
                    const pendientes = poliza.recibos.filter(recibo => ['pendiente', 'atrasado'].includes(recibo.estadoRecibo));
                    poliza.saldoRestante = pendientes.reduce((total, recibo) => total + (Number(recibo.montoRecibo) || 0), 0);
                    poliza.proximoPago = pendientes
                        .map(recibo => recibo.fechaVencimientoRecibo)
                        .filter(Boolean)
                        .sort((a, b) => new Date(a) - new Date(b))[0] || null;
                    poliza.estadoPago = poliza.saldoRestante === 0
                        ? 'pagado_completo'
                        : poliza.recibos.some(recibo => recibo.estadoRecibo === 'pagado')
                            ? 'al_corriente'
                            : 'pendiente';
                }
                poliza.estado = estadoImportado || poliza.estado || 'Activa';
                const datosUpsert = {
                    empresaId,
                    numeroPoliza: numeroPolizaTrim,
                    asesorId: poliza.asesorId,
                    asesorNombre: poliza.asesorNombre || 'General',
                    clienteId: clienteDoc._id,
                    cliente: clienteDoc.nombre,
                    clienteTelefono: poliza.clienteTelefono || '',
                    clienteEmail: poliza.clienteEmail || '',
                    numeroSerie: poliza.numeroSerie || grupo.datos.numeroSerie || '',
                    descripcionVehiculo: poliza.descripcionVehiculo || grupo.datos.descripcionVehiculo || '',
                    aseguradora: poliza.aseguradora,
                    tipoPago: poliza.tipoPago,
                    tipoSeguro: poliza.tipoSeguro,
                    fechas: poliza.fechas,
                    primaTotal: poliza.primaTotal,
                    primaNeta: poliza.primaNeta ?? 0,
                    estado: poliza.estado || 'Activa'
                };
                if (esNueva || esCobranza) {
                    datosUpsert.recibos = poliza.recibos.map(recibo => recibo.toObject ? recibo.toObject() : recibo);
                    datosUpsert.pagos = poliza.pagos.map(pago => pago.toObject ? pago.toObject() : pago);
                    datosUpsert.saldoRestante = poliza.saldoRestante;
                    datosUpsert.proximoPago = poliza.proximoPago;
                    datosUpsert.estadoPago = poliza.estadoPago;
                }
                if (!esNueva) {
                    if (esCobranza) {
                        Object.assign(cambiosImportados, {
                            recibos: datosUpsert.recibos,
                            pagos: datosUpsert.pagos,
                            saldoRestante: datosUpsert.saldoRestante,
                            proximoPago: datosUpsert.proximoPago,
                            estadoPago: datosUpsert.estadoPago
                        });
                    }
                    if (Object.keys(cambiosImportados).length > 0) {
                        const resultadoActualizacion = await Poliza.updateOne(
                            { _id: poliza._id, empresaId },
                            { $set: cambiosImportados },
                            { runValidators: true }
                        );
                        if (!resultadoActualizacion.matchedCount) {
                            throw new Error('La póliza dejó de existir durante la importación.');
                        }
                        if (resultadoActualizacion.modifiedCount > 0) actualizadas++;
                        else sinCambios++;
                    } else {
                        sinCambios++;
                    }
                    continue;
                }
                const opcionesUpsert = {
                    upsert: true,
                    new: true,
                    setDefaultsOnInsert: true,
                    runValidators: true,
                    includeResultMetadata: true
                };
                let resultadoUpsert;
                try {
                    resultadoUpsert = await Poliza.findOneAndUpdate(
                        filtroPoliza,
                        { $setOnInsert: datosUpsert },
                        opcionesUpsert
                    );
                } catch (error) {
                    if (error.code !== 11000) throw error;
                    const polizaDuplicada = await Poliza.findOne(filtroPoliza);
                    if (!polizaDuplicada) throw error;
                    const cambiosVehiculo = {};
                    for (const campo of ['numeroSerie', 'descripcionVehiculo']) {
                        const valorImportado = grupo.datos[campo];
                        if (valorImportado && valorImportado !== polizaDuplicada[campo]) {
                            cambiosVehiculo[campo] = valorImportado;
                        }
                    }
                    if (Object.keys(cambiosVehiculo).length > 0) {
                        await Poliza.updateOne(
                            { _id: polizaDuplicada._id, empresaId },
                            { $set: cambiosVehiculo }
                        );
                        actualizadas++;
                    } else {
                        sinCambios++;
                    }
                    continue;
                }

                const polizaGuardada = resultadoUpsert?.value || resultadoUpsert;
                if (!polizaGuardada) throw new Error('No se pudo guardar la póliza importada.');
                const actualizada = resultadoUpsert?.lastErrorObject
                    ? resultadoUpsert.lastErrorObject.updatedExisting
                    : esNueva && !resultadoUpsert?.value;
                if (actualizada) actualizadas++;
                else creadas++;
            } catch (error) {
                if (error.code === 11000) {
                    omitidasPorDuplicado++;
                    continue;
                }
                errores.push({ numeroPoliza, error: error.message });
            }
        }

        const procesadas = creadas + actualizadas + sinCambios + omitidasPorDuplicado;
        res.json({
            success: true,
            message: 'Importación exitosa',
            tipoArchivo: esCobranza ? 'Cobranza' : 'Emisiones',
            procesadas,
            creadas,
            actualizadas,
            sinCambios,
            omitidasPorDuplicado,
            ...(errores.length ? { errores } : {})
        });
    } catch (error) {
        console.error('[importarPolizasExcel] Error:', error);
        res.status(error.statusCode || 500).json({
            success: false,
            error: error.statusCode ? error.message : 'Error al importar pólizas desde Excel'
        });
    }
};

const obtenerPolizas = async (req, res) => {
    try {
        const empresaId = req.user.empresaId;
        const userRole = req.user.role;
        const userId = req.user._id || req.user.id;
        const page = req.query.page === undefined ? 1 : Number(req.query.page);
        const limit = req.query.limit === undefined ? 20 : Number(req.query.limit);
        const search = String(req.query.search || '').trim();
        const estadoSolicitado = String(req.query.estado || '').trim();
        const aseguradora = String(req.query.aseguradora || '').trim();
        const asesorNombre = String(req.query.asesorNombre || '').trim();
        const fechaDesde = String(req.query.fechaDesde || '').trim();
        const fechaHasta = String(req.query.fechaHasta || '').trim();
        const fechaISOValida = fecha => {
            if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return false;
            const fechaNormalizada = new Date(`${fecha}T00:00:00.000Z`);
            return !Number.isNaN(fechaNormalizada.getTime())
                && fechaNormalizada.toISOString().slice(0, 10) === fecha;
        };
        const estadosPermitidos = new Set([
            'Activa',
            'PendienteRenovacion',
            'Vencida',
            'Por Vencer',
            'Cancelada',
            'Renovada'
        ]);

        if (!Number.isSafeInteger(page) || page < 1
            || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
            return res.status(400).json({ success: false, error: 'La página debe ser positiva y el límite debe estar entre 1 y 100.' });
        }
        if (search.length > 100 || estadoSolicitado.length > 50
            || aseguradora.length > 120 || asesorNombre.length > 120) {
            return res.status(400).json({ success: false, error: 'Uno de los filtros excede la longitud permitida.' });
        }
        if (estadoSolicitado && !estadosPermitidos.has(estadoSolicitado)) {
            return res.status(400).json({ success: false, error: 'El estado seleccionado no es válido.' });
        }
        const asesorSolicitado = String(req.query.asesorId || '').trim();
        if (userRole === 'admin' && asesorSolicitado
            && !['todos', 'all', 'null', 'undefined'].includes(asesorSolicitado.toLowerCase())
            && !mongoose.Types.ObjectId.isValid(asesorSolicitado)) {
            return res.status(400).json({ success: false, error: 'El asesor seleccionado no es válido.' });
        }
        if ((fechaDesde && !fechaISOValida(fechaDesde))
            || (fechaHasta && !fechaISOValida(fechaHasta))
            || (fechaDesde && fechaHasta && fechaDesde > fechaHasta)) {
            return res.status(400).json({ success: false, error: 'El rango de fechas no es válido.' });
        }
        
        // Construir filtro base
        let filtro = {
            empresaId,
            deletedAt: null,
            estado: { $ne: 'Renovada' }
        };
        
        // RBAC: Si el usuario es admin, puede ver todas las pólizas de la empresa
        // Si viene un query param asesorId, filtra por ese asesor específico
        if (userRole === 'admin') {
            if (asesorSolicitado && !['todos', 'all', 'null', 'undefined'].includes(asesorSolicitado.toLowerCase())) {
                filtro.asesorId = asesorSolicitado;
            }
        } else {
            // Si no es admin, SOLO puede ver sus propias pólizas
            filtro.asesorId = userId;
        }

        if (estadoSolicitado) {
            filtro.estado = estadoSolicitado === 'Vencida'
                ? { $in: ['Vencida', 'Por Vencer'] }
                : estadoSolicitado;
        }
        if (aseguradora) filtro.aseguradora = aseguradora;
        const filtrosCompuestos = [];
        if (asesorNombre === '__sin_asesor__') {
            filtrosCompuestos.push({
                $or: [
                    { asesorNombre: { $in: ['', null] } },
                    { asesorId: { $exists: false } },
                    { asesorId: null }
                ]
            });
        } else if (asesorNombre) {
            const asesor = await Usuario.findOne({
                empresaId,
                $or: [{ username: asesorNombre }, { nombre: asesorNombre }]
            }).select('_id').lean();
            filtrosCompuestos.push({
                $or: [
                    { asesorNombre },
                    ...(asesor ? [{ asesorId: asesor._id }] : [])
                ]
            });
        }
        if (search) {
            const textoEscapado = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const busqueda = new RegExp(textoEscapado, 'i');
            filtrosCompuestos.push({
                $or: [
                    { numeroPoliza: busqueda },
                    { cliente: busqueda },
                    { numeroSerie: busqueda },
                    { descripcionVehiculo: busqueda },
                    { vehiculo: busqueda },
                    { asesorNombre: busqueda }
                ]
            });
        }
        if (filtrosCompuestos.length) filtro.$and = filtrosCompuestos;
        if (fechaDesde || fechaHasta) {
            filtro['fechas.inicio'] = {};
            if (fechaDesde) filtro['fechas.inicio'].$gte = new Date(`${fechaDesde}T00:00:00.000Z`);
            if (fechaHasta) filtro['fechas.inicio'].$lte = new Date(`${fechaHasta}T23:59:59.999Z`);
        }

        const filtroAsesores = { empresaId, deletedAt: null };
        if (userRole !== 'admin') filtroAsesores.asesorId = userId;
        const filtroUsuarios = { empresaId };
        if (userRole !== 'admin') filtroUsuarios._id = userId;

        const [polizas, total, seriesDuplicadas, aseguradoras, nombresAsesores, usuariosAsesores, tienePolizasSinAsesor] = await Promise.all([
            Poliza.find(filtro)
                .populate('asesorId', 'username')
                .populate('flotillaId', 'nombre')
                .sort({ 'fechas.inicio': -1, createdAt: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .lean(),
            Poliza.countDocuments(filtro),
            Poliza.aggregate([
                {
                    $match: {
                        empresaId,
                        deletedAt: null,
                        estado: { $regex: /^\s*activa\s*$/i },
                        numeroSerie: { $exists: true, $nin: ['', null] }
                    }
                },
                {
                    $group: {
                        _id: {
                            $toUpper: {
                                $trim: { input: { $toString: { $ifNull: ['$numeroSerie', ''] } } }
                            }
                        },
                        total: { $sum: 1 }
                    }
                },
                { $match: { total: { $gt: 1 } } }
            ]),
            Poliza.distinct('aseguradora', { empresaId, deletedAt: null }),
            Poliza.distinct('asesorNombre', filtroAsesores),
            Usuario.find(filtroUsuarios).select('username nombre').lean(),
            userRole === 'admin'
                ? Poliza.exists({
                    empresaId,
                    deletedAt: null,
                    $or: [
                        { asesorNombre: { $in: ['', null] } },
                        { asesorId: { $exists: false } },
                        { asesorId: null }
                    ]
                })
                : Promise.resolve(false)
        ]);
        const seriesDuplicadasSet = new Set(seriesDuplicadas.map(serie => serie._id));
        const asesoresDisponibles = [...new Set([
            ...nombresAsesores,
            ...usuariosAsesores.map(asesor => asesor.username || asesor.nombre)
        ].filter(Boolean))].sort((a, b) => a.localeCompare(b, 'es'));
        
        const data = polizas.map(poliza => {
            const asesor = poliza.asesorId;
            const serieNormalizada = String(poliza.numeroSerie || '').trim().toLocaleUpperCase();
            return {
                ...poliza,
                asesorNombre: asesor?.username || poliza.asesorNombre || '',
                asesorId: asesor?._id || asesor,
                tieneSerieDuplicada: Boolean(serieNormalizada
                    && /^activa$/i.test(String(poliza.estado || '').trim())
                    && seriesDuplicadasSet.has(serieNormalizada))
            };
        });

        res.json({
            success: true,
            data,
            total,
            page,
            totalPages: Math.ceil(total / limit),
            filters: {
                aseguradoras: aseguradoras.filter(Boolean).sort((a, b) => a.localeCompare(b, 'es')),
                asesores: asesoresDisponibles,
                tienePolizasSinAsesor: Boolean(tienePolizasSinAsesor)
            }
        });
    } catch (error) {
        console.error('Error al obtener pólizas:', error);
        res.status(500).json({ error: 'Error al obtener las pólizas', details: error.message });
    }
};

const actualizarPoliza = async (req, res) => {
    try {
        const { id } = req.params;
        const empresaId = req.user.empresaId;

        const polizaExistente = await Poliza.findOne({ _id: id, empresaId, deletedAt: null })
            .select('+datosTarjeta');
        if (!polizaExistente) {
            return res.status(404).json({ error: 'Póliza no encontrada o no pertenece a tu empresa' });
        }

        const cargoAutomatico = validarCamposCargoAutomatico(req.body);
        if (cargoAutomatico.error) {
            return res.status(400).json({ error: cargoAutomatico.error });
        }
        const clienteTelefonoEnviado = Object.prototype.hasOwnProperty.call(req.body, 'clienteTelefono');
        const clienteTelefonoNormalizado = clienteTelefonoEnviado
            ? String(req.body.clienteTelefono ?? '').trim()
            : '';
        const forzarRecalculo = req.body.forzarRecalculo === true;
        const datosActualizacion = { ...req.body };
        if (clienteTelefonoEnviado) datosActualizacion.clienteTelefono = clienteTelefonoNormalizado;
        Object.assign(datosActualizacion, cargoAutomatico.campos);
        const reciboPrimerSolicitado = Array.isArray(req.body.recibos) ? req.body.recibos[0] : null;
        const montoPrimerSolicitadoRaw = req.body.montoPrimerReciboManual
            ?? reciboPrimerSolicitado?.montoRecibo;
        const montoPrimerReciboSolicitado = montoPrimerSolicitadoRaw === ''
            || montoPrimerSolicitadoRaw === null
            || montoPrimerSolicitadoRaw === undefined
            ? null
            : Number(montoPrimerSolicitadoRaw);
        const montoPrimerReciboActual = Number(polizaExistente.recibos?.[0]?.montoRecibo);
        const montoPrimerReciboCambio = Number.isFinite(montoPrimerReciboSolicitado)
            && (!Number.isFinite(montoPrimerReciboActual)
                || Math.round(montoPrimerReciboSolicitado * 100) !== Math.round(montoPrimerReciboActual * 100));
        const { esCargoAutomatico, datosTarjeta } = req.body;
        const tieneFlagCargoAutomatico = Object.prototype.hasOwnProperty.call(req.body, 'esCargoAutomatico');
        const esCargoAutomaticoFinal = tieneFlagCargoAutomatico
            ? esCargoAutomatico
            : polizaExistente.esCargoAutomatico === true;
        let tarjetaFinal = polizaExistente.datosTarjeta;
        if (!esCargoAutomaticoFinal) {
            tarjetaFinal = '';
        } else if (typeof datosTarjeta === 'string' && datosTarjeta.trim() && !datosTarjeta.includes('••••')) {
            tarjetaFinal = cryptoHelper.encrypt(cargoAutomatico.campos.datosTarjeta);
        }
        datosActualizacion.esCargoAutomatico = esCargoAutomaticoFinal;
        datosActualizacion.datosTarjeta = tarjetaFinal;
        delete datosActualizacion.forzarRecalculo;
        delete datosActualizacion.recalcularRecibos;
        delete datosActualizacion.confirmarMontosIncoherentes;
        delete datosActualizacion.montoPrimerReciboManual;
        delete datosActualizacion.duplicateAction;
        delete datosActualizacion.polizaAnteriorId;
        if (datosActualizacion.estado !== undefined && !ESTADOS_POLIZA_VALIDOS.includes(datosActualizacion.estado)) {
            return res.status(400).json({ error: 'El estado de póliza no es válido.' });
        }
        if (datosActualizacion.moneda !== undefined && !['MXN', 'USD'].includes(datosActualizacion.moneda)) {
            return res.status(400).json({ error: 'La moneda debe ser MXN o USD.' });
        }
        if (datosActualizacion.tipoPoliza !== undefined
            && !['Individual', 'Flotilla'].includes(datosActualizacion.tipoPoliza)) {
            return res.status(400).json({ error: 'El tipo de póliza no es válido.' });
        }
        if (datosActualizacion.tipoPoliza === 'Individual') {
            const unidadesExistentes = polizaExistente.unidadesFlotilla || [];
            if (unidadesExistentes.length > 1) {
                return res.status(409).json({
                    error: 'No se puede cambiar a Individual mientras la póliza conserve más de una unidad de flotilla.'
                });
            }
            if (unidadesExistentes.length === 1) {
                const unidad = unidadesExistentes[0];
                datosActualizacion.numeroSerie = datosActualizacion.numeroSerie || unidad.serie || '';
                datosActualizacion.descripcionVehiculo = datosActualizacion.descripcionVehiculo
                    || [unidad.vehiculo, unidad.modelo].filter(Boolean).join(' ');
                datosActualizacion.vehiculo = datosActualizacion.vehiculo || unidad.vehiculo || '';
                datosActualizacion.placas = datosActualizacion.placas || unidad.placas || '';
                datosActualizacion.motor = datosActualizacion.motor || unidad.motor || '';
                datosActualizacion.inciso = datosActualizacion.inciso || unidad.inciso || '1';
                datosActualizacion.primaNeta = Number(datosActualizacion.primaNeta)
                    || Number(unidad.primaNeta)
                    || 0;
                datosActualizacion.primaTotal = Number(datosActualizacion.primaTotal)
                    || Number(unidad.primaTotal)
                    || 0;
                datosActualizacion.gastosExpedicion = Number(datosActualizacion.gastosExpedicion)
                    || Number(unidad.gastosExpedicion)
                    || 0;
                datosActualizacion.recargoPagoFraccionado = Number(datosActualizacion.recargoPagoFraccionado)
                    || Number(unidad.financiamiento)
                    || 0;
                datosActualizacion.iva = Number(datosActualizacion.iva) || Number(unidad.iva) || 0;
                datosActualizacion.unidadesFlotilla = [];
                datosActualizacion.cantidadUnidadesActivas = 0;
            }
        }

        if (datosActualizacion.duracionMeses !== undefined) {
            datosActualizacion.duracionMeses = normalizarDuracionMeses(datosActualizacion.duracionMeses);
            if (datosActualizacion.duracionMeses === null) {
                return res.status(400).json({ error: 'La duración debe ser un número entero de meses igual o mayor a 1.' });
            }
        }
        if (datosActualizacion.primaNeta !== undefined) {
            datosActualizacion.primaNeta = Number(datosActualizacion.primaNeta) || 0;
        }
        if (datosActualizacion.otrosServiciosContratados !== undefined) {
            const otrosServiciosContratados = Number(datosActualizacion.otrosServiciosContratados);
            if (!Number.isFinite(otrosServiciosContratados) || otrosServiciosContratados < 0) {
                return res.status(400).json({ error: 'Otros servicios debe ser un monto válido mayor o igual a 0.' });
            }
            datosActualizacion.otrosServiciosContratados = otrosServiciosContratados;
        }
        if (datosActualizacion.gastosExpedicion !== undefined) {
            datosActualizacion.gastosExpedicion = Number(datosActualizacion.gastosExpedicion) || 0;
        }
        for (const campo of ['recargoPagoFraccionado', 'iva']) {
            if (datosActualizacion[campo] !== undefined) {
                datosActualizacion[campo] = Number(datosActualizacion[campo]) || 0;
            }
        }

        if (datosActualizacion.fechas) {
            datosActualizacion.fechas = normalizarFechasPoliza({
                ...(polizaExistente.fechas?.toObject?.() || polizaExistente.fechas || {}),
                ...datosActualizacion.fechas
            });
        }

        const fechasCambiaron = datosActualizacion.fechas && (
            (datosActualizacion.fechas.inicio && polizaExistente.fechas?.inicio &&
                new Date(datosActualizacion.fechas.inicio).getTime() !== new Date(polizaExistente.fechas.inicio).getTime()) ||
            (datosActualizacion.fechas.vencimiento && polizaExistente.fechas?.vencimiento &&
                new Date(datosActualizacion.fechas.vencimiento).getTime() !== new Date(polizaExistente.fechas.vencimiento).getTime())
        );
        const tipoPagoCambio = datosActualizacion.tipoPago && datosActualizacion.tipoPago !== polizaExistente.tipoPago;
        const duracionMesesActual = normalizarDuracionMeses(polizaExistente.duracionMeses) || 12;
        const duracionMesesNueva = datosActualizacion.duracionMeses ?? duracionMesesActual;
        const duracionMesesCambio = duracionMesesNueva !== duracionMesesActual;
        const sinPagosRegistrados = !polizaExistente.pagos || polizaExistente.pagos.length === 0;
        const cambioImportePlan = [
            'primaTotal',
            'primaNeta',
            'otrosServiciosContratados',
            'gastosExpedicion',
            'recargoPagoFraccionado',
            'iva',
            'primerPago',
            'montoAbono'
        ].some(campo =>
            datosActualizacion[campo] !== undefined
            && (Number(datosActualizacion[campo]) || 0) !== (Number(polizaExistente[campo]) || 0)
        );
        const cambioEmisionEnPrimerPago = datosActualizacion.emisionEnPrimerPago !== undefined
            && Boolean(datosActualizacion.emisionEnPrimerPago) !== Boolean(polizaExistente.emisionEnPrimerPago);
        const planRecibosCambio = Boolean(
            fechasCambiaron
            || tipoPagoCambio
            || duracionMesesCambio
            || cambioImportePlan
            || cambioEmisionEnPrimerPago
            || montoPrimerReciboCambio
            || req.body.recalcularRecibos === true
            || forzarRecalculo
        );

        if (fechasCambiaron || tipoPagoCambio) {
            const inicioBase = datosActualizacion.fechas?.inicio || polizaExistente.fechas?.inicio;
            const vencimiento = datosActualizacion.fechas?.vencimiento || polizaExistente.fechas?.vencimiento;
            const tipoPago = datosActualizacion.tipoPago || polizaExistente.tipoPago || 'anual';

            if (inicioBase && (sinPagosRegistrados || fechasCambiaron || tipoPagoCambio)) {
                let proximoPago = calcularProximoPago(inicioBase, tipoPago);
                if (vencimiento && proximoPago > vencimiento) {
                    proximoPago = vencimiento;
                }
                datosActualizacion.proximoPago = proximoPago;
            } else if (vencimiento && polizaExistente.proximoPago && polizaExistente.proximoPago > vencimiento) {
                datosActualizacion.proximoPago = vencimiento;
            }
        }

        if (planRecibosCambio) {
            const primaTotal = Number(datosActualizacion.primaTotal ?? polizaExistente.primaTotal) || 0;
            const primerPago = Number(datosActualizacion.primerPago ?? polizaExistente.primerPago) || 0;
            const montoAbono = Number(datosActualizacion.montoAbono ?? polizaExistente.montoAbono) || 0;
            const tipoPago = datosActualizacion.tipoPago || polizaExistente.tipoPago || 'anual';
            const duracionMeses = datosActualizacion.duracionMeses ?? duracionMesesActual;
            const fechaInicio = datosActualizacion.fechas?.inicio || polizaExistente.fechas?.inicio;
            datosActualizacion.recibos = regenerarRecibosPendientes({
                recibosActuales: polizaExistente.recibos || [],
                primaTotal,
                fechaInicio,
                tipoPago,
                duracionMeses,
                primerPago,
                montoAbono,
                primaNeta: datosActualizacion.primaNeta ?? polizaExistente.primaNeta,
                recargos: datosActualizacion.recargoPagoFraccionado ?? polizaExistente.recargoPagoFraccionado,
                otrosServiciosContratados: datosActualizacion.otrosServiciosContratados ?? polizaExistente.otrosServiciosContratados,
                gastosExpedicion: datosActualizacion.gastosExpedicion ?? polizaExistente.gastosExpedicion,
                emisionEnPrimerPago: datosActualizacion.emisionEnPrimerPago ?? polizaExistente.emisionEnPrimerPago,
                recalcularPagoNeto: cambioEmisionEnPrimerPago
                    || cambioImportePlan
                    || montoPrimerReciboCambio,
                forzarRecalculo
            });
            if (montoPrimerReciboCambio) {
                datosActualizacion.recibos = reestructurarRecibosPorPrimerMonto(
                    datosActualizacion.recibos,
                    primaTotal,
                    montoPrimerReciboSolicitado,
                    {
                        primaNeta: datosActualizacion.primaNeta ?? polizaExistente.primaNeta,
                        otrosServiciosContratados: datosActualizacion.otrosServiciosContratados
                            ?? polizaExistente.otrosServiciosContratados,
                        gastosExpedicion: datosActualizacion.gastosExpedicion
                            ?? polizaExistente.gastosExpedicion,
                        recargos: datosActualizacion.recargoPagoFraccionado
                            ?? polizaExistente.recargoPagoFraccionado,
                        montoAbono: datosActualizacion.montoAbono ?? polizaExistente.montoAbono,
                        primerPago: datosActualizacion.primerPago ?? polizaExistente.primerPago,
                        emisionEnPrimerPago: datosActualizacion.emisionEnPrimerPago
                            ?? polizaExistente.emisionEnPrimerPago,
                        recalcularPagoNeto: cambioEmisionEnPrimerPago
                            || cambioImportePlan
                            || montoPrimerReciboCambio
                    }
                );
            }
            if (validarImportesRecibosConConfirmacion(
                res,
                datosActualizacion.recibos,
                primaTotal,
                req.body.confirmarMontosIncoherentes === true
            )) {
                return;
            }
            const primerReciboVigente = datosActualizacion.recibos.find(recibo =>
                /^REC-1$/i.test(String(recibo.numeroRecibo || ''))
            );
            const recibosSubsecuentesVigentes = datosActualizacion.recibos.filter(recibo =>
                /^REC-(?!1$)\d+$/i.test(String(recibo.numeroRecibo || ''))
            );
            if (primerReciboVigente) datosActualizacion.primerPago = Number(primerReciboVigente.montoRecibo) || 0;
            if (recibosSubsecuentesVigentes.length) {
                datosActualizacion.montoAbono = Number(recibosSubsecuentesVigentes[0].montoRecibo) || 0;
            }
            const recibosPendientes = datosActualizacion.recibos.filter(recibo => !esReciboPagado(recibo));
            datosActualizacion.saldoRestante = Number(recibosPendientes
                .reduce((total, recibo) => total + (Number(recibo.montoRecibo) || 0), 0)
                .toFixed(2));
            datosActualizacion.estadoPago = datosActualizacion.saldoRestante === 0 ? 'pagado_completo' : 'al_corriente';
            datosActualizacion.proximoPago = recibosPendientes[0]?.fechaVencimientoRecibo || null;
        } else if (Array.isArray(datosActualizacion.recibos)) {
            if (validarImportesRecibosConConfirmacion(
                res,
                datosActualizacion.recibos,
                Number(datosActualizacion.primaTotal ?? polizaExistente.primaTotal) || 0,
                req.body.confirmarMontosIncoherentes === true
            )) {
                return;
            }
        }

        const datosClienteCambiaron = datosActualizacion.cliente !== undefined
            || datosActualizacion.clienteEmail !== undefined
            || datosActualizacion.clienteTelefono !== undefined
            || datosActualizacion.clienteId !== undefined;

        if (datosClienteCambiaron) {
            const asesorParaCliente = datosActualizacion.asesorId || polizaExistente.asesorId;
            const clienteVinculado = await vincularOCrearCliente({
                empresaId,
                asesorId: asesorParaCliente,
                clienteNombre: datosActualizacion.cliente ?? polizaExistente.cliente,
                clienteEmail: datosActualizacion.clienteEmail,
                clienteTelefono: clienteTelefonoNormalizado || undefined,
                actualizarNombreCliente: datosActualizacion.cliente !== undefined,
                clienteId: datosActualizacion.clienteId || polizaExistente.clienteId
            });

            datosActualizacion.clienteId = clienteVinculado.clienteId;
            if (clienteVinculado.clienteId) {
                datosActualizacion.cliente = clienteVinculado.nombre || datosActualizacion.cliente || polizaExistente.cliente;
                datosActualizacion.clienteEmail = datosActualizacion.clienteEmail !== undefined
                    ? (clienteVinculado.email || datosActualizacion.clienteEmail)
                    : (clienteVinculado.email || polizaExistente.clienteEmail || '');
                datosActualizacion.clienteTelefono = clienteTelefonoEnviado
                    ? clienteTelefonoNormalizado
                    : (clienteVinculado.telefono || polizaExistente.clienteTelefono || '');
            }
        }

        const tipoPolizaActualizada = datosActualizacion.tipoPoliza || polizaExistente.tipoPoliza;
        if (tipoPolizaActualizada === 'Individual') {
            datosActualizacion.flotillaId = null;
            datosActualizacion.driveFlotillaFolderId = null;
        } else if (tipoPolizaActualizada === 'Flotilla'
            || Object.prototype.hasOwnProperty.call(req.body, 'flotillaId')) {
            const flotillaIdSolicitada = Object.prototype.hasOwnProperty.call(req.body, 'flotillaId')
                ? req.body.flotillaId
                : polizaExistente.flotillaId;
            const flotillaVinculada = await buscarFlotillaDeCliente({
                flotillaId: flotillaIdSolicitada,
                empresaId,
                clienteId: datosActualizacion.clienteId || polizaExistente.clienteId,
                tipoPoliza: tipoPolizaActualizada
            });
            datosActualizacion.flotillaId = flotillaVinculada?._id || null;
            datosActualizacion.driveFlotillaFolderId = flotillaVinculada?.driveFolderId || null;
        }

        polizaExistente.set(datosActualizacion);
        const poliza = await polizaExistente.save();
        res.json(poliza);
    } catch (error) {
        console.error('Error al actualizar póliza:', error);
        res.status(error.statusCode || 500).json({
            error: error.statusCode ? error.message : 'Error al actualizar la póliza',
            details: error.statusCode ? undefined : error.message
        });
    }
};
const recalcularRecibos = async (req, res) => {
    try {
        const empresaId = req.user.empresaId;
        const poliza = await Poliza.findOne({ _id: req.params.id, empresaId, deletedAt: null });
        if (!poliza) {
            return res.status(404).json({ error: 'Póliza no encontrada o no pertenece a tu empresa' });
        }

        const obtenerImporte = (valor, respaldo) => {
            if (valor === undefined || valor === null || valor === '') return Number(respaldo) || 0;
            const importe = Number(valor);
            return Number.isFinite(importe) ? importe : null;
        };
        const primaTotal = obtenerImporte(req.body.costoTotal ?? req.body.primaTotal, poliza.primaTotal);
        const primerPago = obtenerImporte(req.body.pagoInicial ?? req.body.primerPago, poliza.primerPago);
        const montoAbono = obtenerImporte(req.body.montoAbono, poliza.montoAbono);
        const otrosServiciosContratados = obtenerImporte(
            req.body.otrosServiciosContratados,
            poliza.otrosServiciosContratados
        );
        const duracionMeses = normalizarDuracionMeses(req.body.duracionMeses ?? poliza.duracionMeses);
        if ([primaTotal, primerPago, montoAbono, otrosServiciosContratados].includes(null)
            || otrosServiciosContratados < 0) {
            return res.status(400).json({ error: 'Los montos deben ser valores numéricos válidos' });
        }
        if (duracionMeses === null) {
            return res.status(400).json({ error: 'La duración debe ser un número entero de meses igual o mayor a 1.' });
        }

        const fechaInicio = req.body.fechaInicio || req.body.fechas?.inicio || poliza.fechas?.inicio;
        const fechaInicioDate = normalizarFechaLocal(fechaInicio) || new Date(`${String(fechaInicio).slice(0, 10)}T12:00:00`);
        if (!fechaInicio || Number.isNaN(fechaInicioDate.getTime())) {
            return res.status(400).json({ error: 'La fecha de inicio no es válida' });
        }
        for (const recibo of poliza.recibos || []) {
            if (recibo.liquidadoConAjuste === true) recibo.estadoRecibo = 'pagado';
        }
        const tipoPago = String(req.body.formaPago || req.body.tipoPago || poliza.tipoPago || 'anual').toLowerCase();
        const emisionEnPrimerPago = req.body.emisionEnPrimerPago ?? poliza.emisionEnPrimerPago;
        poliza.recibos = regenerarRecibosPendientes({
            recibosActuales: poliza.recibos || [],
            primaTotal,
            fechaInicio: fechaInicioDate,
            tipoPago,
            duracionMeses,
            primerPago,
            montoAbono,
            primaNeta: req.body.primaNeta ?? poliza.primaNeta,
            recargos: req.body.recargoPagoFraccionado ?? poliza.recargoPagoFraccionado,
            otrosServiciosContratados,
            gastosExpedicion: req.body.gastosExpedicion ?? poliza.gastosExpedicion,
            emisionEnPrimerPago,
            recalcularPagoNeto: true
        });
        if (req.body.montoPrimerReciboManual !== undefined
            && req.body.montoPrimerReciboManual !== null) {
            poliza.recibos = reestructurarRecibosPorPrimerMonto(
                poliza.recibos,
                primaTotal,
                Number(req.body.montoPrimerReciboManual),
                {
                    primaNeta: req.body.primaNeta ?? poliza.primaNeta,
                    otrosServiciosContratados,
                    gastosExpedicion: req.body.gastosExpedicion ?? poliza.gastosExpedicion,
                    recargos: req.body.recargoPagoFraccionado ?? poliza.recargoPagoFraccionado,
                    montoAbono,
                    primerPago,
                    emisionEnPrimerPago,
                    recalcularPagoNeto: true
                }
            );
        }
        if (validarImportesRecibosConConfirmacion(
            res,
            poliza.recibos,
            primaTotal,
            req.body.confirmarMontosIncoherentes === true
        )) {
            return;
        }

        const primerReciboVigente = poliza.recibos.find(recibo =>
            /^REC-1$/i.test(String(recibo.numeroRecibo || ''))
        );
        const recibosSubsecuentesVigentes = poliza.recibos.filter(recibo =>
            /^REC-(?!1$)\d+$/i.test(String(recibo.numeroRecibo || ''))
        );
        const primerPagoVigente = primerReciboVigente
            ? Number(primerReciboVigente.montoRecibo) || 0
            : primerPago;
        const montoAbonoVigente = recibosSubsecuentesVigentes.length
            ? Number(recibosSubsecuentesVigentes[0].montoRecibo) || 0
            : montoAbono;
        poliza.primaTotal = primaTotal;
        if (req.body.primaNeta !== undefined) {
            poliza.primaNeta = obtenerImporte(req.body.primaNeta, poliza.primaNeta) ?? poliza.primaNeta;
        }
        poliza.otrosServiciosContratados = otrosServiciosContratados;
        poliza.primerPago = primerPagoVigente;
        poliza.montoAbono = montoAbonoVigente;
        poliza.tipoPago = tipoPago;
        poliza.emisionEnPrimerPago = emisionEnPrimerPago;
        poliza.duracionMeses = duracionMeses;
        poliza.fechas.inicio = fechaInicioDate;
        const primerPendiente = poliza.recibos.find(recibo =>
            recibo.estadoRecibo?.toLowerCase() === 'pendiente'
            || recibo.estado?.toLowerCase() === 'pendiente'
        );
        const reciboReferencia = primerPendiente || poliza.recibos[0];
        poliza.saldoRestante = poliza.recibos
            .filter(recibo => !esReciboPagado(recibo)
                && ['pendiente', 'atrasado'].includes(
                    String(recibo.estadoRecibo || recibo.estado || '').toLowerCase()
                ))
            .reduce((total, recibo) => total + Math.max(
                0,
                (Number(recibo.montoRecibo) || 0) - (Number(recibo.montoPagado) || 0)
            ), 0);
        poliza.saldoPendiente = poliza.saldoRestante;
        poliza.estadoPago = poliza.saldoRestante === 0 ? 'pagado_completo' : 'al_corriente';
        poliza.proximoPago = reciboReferencia
            ? reciboReferencia.fechaVencimientoRecibo || reciboReferencia.fechaVencimiento || null
            : null;

        await poliza.save();
        return res.json({ success: true, message: 'Recibos recalculados correctamente', poliza });
    } catch (error) {
        console.error('[recalcularRecibos] Error:', error);
        return res.status(500).json({ error: 'Error al recalcular los recibos', details: error.message });
    }
};

const eliminarPoliza = async (req, res) => {
    try {
        const { id } = req.params;
        const empresaId = req.user.empresaId;
        
        // FASE 2: SOFT DELETE - Solo actualiza deletedAt en lugar de borrar
        const poliza = await Poliza.findOneAndUpdate(
            { _id: id, empresaId, deletedAt: null },
            { deletedAt: new Date() },
            { new: true }
        );
        
        if (!poliza) {
            return res.status(404).json({ error: 'Póliza no encontrada o no pertenece a tu empresa' });
        }

        if (poliza.polizaAnteriorId) {
            const polizaVieja = await Poliza.findOne({
                _id: poliza.polizaAnteriorId,
                empresaId,
                deletedAt: null,
                estado: 'Renovada'
            });
            if (polizaVieja) {
                polizaVieja.estado = 'Activa';
                await polizaVieja.save();
            }
        }
        
        res.json({ message: 'Póliza enviada a papelera de reciclaje' });
    } catch (error) {
        console.error('Error al eliminar póliza:', error);
        res.status(500).json({ error: 'Error al eliminar la póliza', details: error.message });
    }
};

const cancelarPoliza = async (req, res) => {
    try {
        const poliza = await Poliza.findOne({
            _id: req.params.id,
            empresaId: req.user.empresaId,
            deletedAt: null
        });
        if (!poliza) {
            return res.status(404).json({ error: 'Póliza no encontrada' });
        }

        poliza.estado = 'Cancelada';
        if (poliza.recibos && poliza.recibos.length > 0) {
            poliza.recibos.forEach(recibo => {
                const estadoRecibo = (recibo.estadoRecibo || recibo.estado || '').toLowerCase();
                if (estadoRecibo === 'pendiente') {
                    recibo.estadoRecibo = 'cancelado';
                }
            });
        }
        poliza.proximoPago = null;

        await poliza.save();
        return res.json({ success: true, message: 'Póliza cancelada correctamente', poliza });
    } catch (error) {
        console.error('[cancelarPoliza] Error:', error);
        return res.status(500).json({ error: 'Error al cancelar la póliza', details: error.message });
    }
};

const obtenerPolizaPorId = async (req, res) => {
    try {
        const { id } = req.params;
        const empresaId = req.user.empresaId;
        
        // Buscar por id, empresaId y que no esté eliminada, con populate de clienteId
        const poliza = await Poliza.findOne({ _id: id, empresaId, deletedAt: null })
            .select('+datosTarjeta')
            .populate('clienteId', 'nombre telefono email')
            .populate('asesorId', 'username nombre email')
            .populate('flotillaId', 'nombre')
            .lean();
        
        if (!poliza) {
            return res.status(404).json({ error: 'Póliza no encontrada o no pertenece a tu empresa' });
        }
        
        const tieneDatosTarjeta = Boolean(poliza.datosTarjeta);
        res.json({
            ...poliza,
            datosTarjeta: tieneDatosTarjeta ? REFERENCIA_TARJETA_MASCARADA : '',
            tieneDatosTarjeta
        });
    } catch (error) {
        console.error('Error al obtener póliza:', error);
        res.status(500).json({ error: 'Error al obtener la póliza', details: error.message });
    }
};

const obtenerDatosTarjetaDesencriptados = async (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.set('Pragma', 'no-cache');
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, error: 'El identificador de póliza no es válido.' });
        }

        const filtroTenant = req.tenantFilter
            ?? (req.user.isSuperAdmin ? {} : { empresaId: req.user.empresaId });
        const poliza = await Poliza.findOne({
            _id: id,
            deletedAt: null,
            ...filtroTenant
        }).select('+datosTarjeta').lean();
        if (!poliza) {
            return res.status(404).json({ success: false, error: 'Póliza no encontrada.' });
        }

        const userId = req.user._id || req.user.id;
        if (req.user.role !== 'admin'
            && req.user.isSuperAdmin !== true
            && String(poliza.asesorId) !== String(userId)) {
            return res.status(403).json({ success: false, error: 'No tienes permiso para consultar esta referencia.' });
        }
        if (poliza.esCargoAutomatico !== true) {
            return res.status(409).json({ success: false, error: 'La póliza no está configurada para cargo automático.' });
        }
        if (!poliza.datosTarjeta) {
            return res.status(404).json({ success: false, error: 'La póliza no tiene una referencia de tarjeta guardada.' });
        }

        const valorCifrado = cryptoHelper.isEncrypted(poliza.datosTarjeta)
            ? poliza.datosTarjeta
            : cifrarReferenciaTarjeta(poliza.datosTarjeta);
        const datosTarjeta = cryptoHelper.isEncrypted(poliza.datosTarjeta)
            ? cryptoHelper.decrypt(poliza.datosTarjeta)
            : poliza.datosTarjeta;
        if (valorCifrado !== poliza.datosTarjeta) {
            const migracion = await Poliza.updateOne(
                { _id: poliza._id, empresaId: poliza.empresaId, datosTarjeta: poliza.datosTarjeta },
                { $set: { datosTarjeta: valorCifrado } }
            );
            if (migracion.matchedCount !== 1) {
                return res.status(409).json({
                    success: false,
                    error: 'La referencia cambió mientras se consultaba. Inténtalo de nuevo.'
                });
            }
        }

        console.info(`[Tarjeta] Referencia consultada por usuario ${userId} en póliza ${poliza._id}.`);
        return res.json({ success: true, datosTarjeta });
    } catch (error) {
        console.error('[obtenerDatosTarjetaDesencriptados] Error:', error);
        return res.status(500).json({
            success: false,
            error: 'No se pudo consultar la referencia de la tarjeta.'
        });
    }
};

// FASE 2: PAPELERA DE RECICLAJE
const obtenerPapelera = async (req, res) => {
    try {
        const asesorId = req.user._id || req.user.id;
        const userRole = req.user.role;

        // Usar req.tenantFilter proporcionado por el middleware applyTenantFilter
        // Esto permite que el Super Admin use el header X-Empresa-Id para cambiar de empresa
        const filtroEmpresa = req.tenantFilter || {};

        // Combinar filtro de empresa con condición de soft delete (usando deletedAt según modelo Poliza.js)
        const filtroPapelera = {
            ...filtroEmpresa,
            deletedAt: { $ne: null }
        };

        // RBAC: Si no es admin, filtrar por asesorId
        if (userRole !== 'admin') {
            filtroPapelera.asesorId = asesorId;
        }

        // Devolver solo pólizas eliminadas (deletedAt != null) respetando el filtro de empresa
        const polizasEliminadas = await Poliza.find(filtroPapelera).sort({ deletedAt: -1 }).lean();

        res.json(polizasEliminadas);
    } catch (error) {
        console.error('Error al obtener papelera:', error);
        res.status(500).json({ error: 'Error al obtener la papelera', details: error.message });
    }
};

const restaurarPoliza = async (req, res) => {
    try {
        const { id } = req.params;
        const empresaId = req.user.empresaId;
        const filtroTenant = req.tenantFilter || { empresaId };
        
        // Restaurar póliza (poner deletedAt en null)
        const poliza = await Poliza.findOneAndUpdate(
            { _id: id, ...filtroTenant, deletedAt: { $ne: null } },
            { deletedAt: null },
            { new: true }
        );
        
        if (!poliza) {
            return res.status(404).json({ error: 'Póliza no encontrada en papelera o no pertenece a tu empresa' });
        }
        
        res.json({ message: 'Póliza restaurada correctamente', poliza });
    } catch (error) {
        console.error('Error al restaurar póliza:', error);
        res.status(500).json({ error: 'Error al restaurar la póliza', details: error.message });
    }
};

const eliminarDefinitivamente = async (req, res) => {
    try {
        const { id } = req.params;
        const empresaId = req.user.empresaId;
        const filtroTenant = req.tenantFilter || { empresaId };
        
        // Eliminar definitivamente (delete real)
        const poliza = await Poliza.findOneAndDelete({ 
            _id: id, 
            ...filtroTenant,
            deletedAt: { $ne: null } 
        });
        
        if (!poliza) {
            return res.status(404).json({ error: 'Póliza no encontrada en papelera o no pertenece a tu empresa' });
        }
        
        res.json({ message: 'Póliza eliminada definitivamente' });
    } catch (error) {
        console.error('Error al eliminar definitivamente:', error);
        res.status(500).json({ error: 'Error al eliminar definitivamente', details: error.message });
    }
};

// FASE 3: GESTIÓN DE PAGOS
const registrarPago = async (req, res) => {
    try {
        const { id } = req.params;
        const { monto, metodoPago, fechaPago } = req.body;
        const empresaId = req.user.empresaId;
        
        // Buscar póliza
        const poliza = await Poliza.findOne({ _id: id, empresaId, deletedAt: null });
        
        if (!poliza) {
            return res.status(404).json({ error: 'Póliza no encontrada o no pertenece a tu empresa' });
        }
        
        // Crear nuevo pago con fecha manual o actual
        const nuevoPago = {
            fechaPago: fechaPago ? new Date(fechaPago) : new Date(),
            monto: parseFloat(monto),
            estado: 'pagado',
            metodoPago: metodoPago || 'efectivo'
        };
        
        // Agregar pago al array
        poliza.pagos.push(nuevoPago);
        
        // Lógica matemática de saldo: Inicializar saldoRestante si es la primera vez
        if (!poliza.saldoRestante || poliza.saldoRestante === 0) {
            poliza.saldoRestante = poliza.primaTotal;
        }
        
        // Restar el monto del pago al saldoRestante
        poliza.saldoRestante -= parseFloat(monto);
        
        // Si saldoRestante <= 0, cambiar estadoPago a 'pagado_completo'
        if (poliza.saldoRestante <= 0) {
            poliza.estadoPago = 'pagado_completo';
            poliza.saldoRestante = 0; // Asegurar que no sea negativo
        } else {
            poliza.estadoPago = 'al_corriente';
        }
        
        // Calcular próximo pago según tipoPago (desde inicio si aún no hay próximo pago)
        const fechaBase = poliza.proximoPago
            || (poliza.fechas?.inicio ? new Date(poliza.fechas.inicio) : new Date());
        let proximoPago = calcularProximoPago(fechaBase, poliza.tipoPago);

        if (poliza.fechas?.vencimiento && proximoPago > poliza.fechas.vencimiento) {
            proximoPago = poliza.fechas.vencimiento;
        }

        poliza.proximoPago = proximoPago;

        // Resetear enlacePago si es pago fraccionado (mensual, trimestral, semestral)
        if (poliza.tipoPago === 'mensual' || poliza.tipoPago === 'trimestral' || poliza.tipoPago === 'semestral') {
            poliza.enlacePago = null;
        }

        await poliza.save();
        res.json({
            message: 'Pago registrado correctamente',
            poliza,
            nuevoProximoPago: proximoPago
        });
    } catch (error) {
        console.error('[registrarPago] Error detallado:', error);
        console.error('[registrarPago] Stack trace:', error.stack);
        res.status(500).json({ error: 'Error al registrar pago', details: error.message });
    }
};

// FASE 5: NOTIFICACIONES MANUALES
const enviarRecordatorioManual = async (req, res) => {
    try {
        const { id } = req.params;
        const { canal, tipo } = req.body;
        const registrarSolo = canal === 'whatsapp' && req.body.registrarSolo === true;
        const empresaId = req.user.empresaId;

        const poliza = await Poliza.findOne({ _id: id, empresaId, deletedAt: null }).lean();
        if (!poliza) return res.status(404).json({ error: 'Póliza no encontrada' });
        if (bloquearRecordatorioCargoAutomatico(res, poliza)) return;
        if (registrarSolo) {
            const messageId = String(req.body.messageIdEnviado || '');
            if (!messageId) {
                return res.status(400).json({ error: 'Falta el identificador del mensaje enviado.' });
            }
            const WhatsappMensaje = require('../models/WhatsappMensaje');
            const mensajeEnviado = await WhatsappMensaje.exists({
                messageId,
                polizaId: poliza._id,
                direccion: 'saliente'
            });
            if (!mensajeEnviado) {
                return res.status(409).json({ error: 'No se encontró el mensaje de WhatsApp enviado para esta póliza.' });
            }
        }

        // PRIORIDAD: Usar datos del modelo Cliente si existe clienteId, fallback a campos de póliza
        let destinatario;
        if (poliza.clienteId) {
            const Cliente = require('../models/Cliente');
            const cliente = await Cliente.findById(poliza.clienteId).lean();
            if (cliente) {
                destinatario = canal === 'email'
                    ? (cliente.email || poliza.clienteEmail || 'prueba_correo@ejemplo.com')
                    : (cliente.telefono || poliza.clienteTelefono || '5512345678');
            } else {
                destinatario = canal === 'email'
                    ? (poliza.clienteEmail || 'prueba_correo@ejemplo.com')
                    : (poliza.clienteTelefono || '5512345678');
            }
        } else {
            destinatario = canal === 'email'
                ? (poliza.clienteEmail || 'prueba_correo@ejemplo.com')
                : (poliza.clienteTelefono || '5512345678');
        }

        const reciboPendiente = Array.isArray(poliza.recibos)
            ? poliza.recibos.find(recibo => String(recibo.estadoRecibo || recibo.estado || '').toLowerCase() === 'pendiente')
            : null;
        const montoPendiente = Number(
            reciboPendiente?.montoRecibo
            ?? reciboPendiente?.pagoNeto
            ?? reciboPendiente?.monto
            ?? poliza.montoAbono
            ?? 0
        );
        const periodoPendiente = reciboPendiente?.periodoCobertura
            ? ` correspondiente al periodo ${reciboPendiente.periodoCobertura}`
            : '';
        const enlacePago = poliza.enlacePago
            ? ` Puedes realizar tu pago de forma segura aquí: ${poliza.enlacePago}`
            : '';
        const moneda = poliza.moneda === 'USD' ? 'USD' : 'MXN';
        const montoFormateado = formatearMontoPoliza(montoPendiente, poliza.moneda);
        let mensaje = tipo === 'vencimiento_poliza'
            ? `Hola ${poliza.cliente || 'Asegurado'}, te saludamos de EME Asesores. Te recordamos que tu póliza No. ${poliza.numeroPoliza} requiere atención. Contacta a tu asesor si necesitas apoyo con la renovación.`
            : `Hola ${poliza.cliente || 'Asegurado'}, te saludamos de EME Asesores. Te escribimos para recordarte amablemente el pago de tu póliza de ${poliza.tipoSeguro || 'seguro'} por la cantidad de ${montoFormateado}${periodoPendiente}. Cualquier duda estamos a tus órdenes.${enlacePago}`;

        const { enviarEmail, enviarWhatsApp } = require('../services/notificationService');
        const Notificacion = require('../models/Notificacion');

        const mensajeRegistrado = registrarSolo && typeof req.body.mensajeEnviado === 'string'
            ? req.body.mensajeEnviado.slice(0, 10000)
            : mensaje;
        const destinatarioRegistrado = registrarSolo && typeof req.body.destinatarioEnviado === 'string'
            ? req.body.destinatarioEnviado.slice(0, 255)
            : destinatario;
        const logNotificacion = new Notificacion({
            empresaId,
            polizaId: poliza._id,
            tipo,
            canal,
            destinatario: destinatarioRegistrado,
            mensaje: mensajeRegistrado
        });

        if (canal === 'email') {
            const cuerpo = construirCorreoCobranza({
                cliente: poliza.cliente,
                mensaje,
                numeroPoliza: poliza.numeroPoliza,
                aseguradora: poliza.aseguradora,
                monto: montoFormateado,
                enlacePago: poliza.enlacePago
            });
            await enviarEmail({ empresaId, destinatario, asunto: 'Recordatorio de Seguro', cuerpo });
        } else if (canal === 'whatsapp' && !registrarSolo) {
            await enviarWhatsApp({ empresaId, destinatario, mensaje });
        }

        logNotificacion.estado = 'enviada';
        logNotificacion.fechaEnvio = new Date();
        if (registrarSolo) logNotificacion.enviadoManualmente = true;
        await logNotificacion.save();

        if (registrarSolo) {
            const diasRestantes = poliza.fechas?.vencimiento
                ? Math.ceil((new Date(poliza.fechas.vencimiento) - new Date()) / (1000 * 60 * 60 * 24))
                : 0;
            const actualizacion = await Poliza.updateOne(
                { _id: poliza._id, empresaId },
                {
                    $push: {
                        historialNotificaciones: {
                            $each: [{
                                fecha: logNotificacion.fechaEnvio,
                                tipo: tipo === 'pago_pendiente' ? 'pago_pendiente' : 'recordatorio_manual',
                                canal: 'whatsapp',
                                mensaje: mensajeRegistrado,
                                estado: 'enviada',
                                diasRestantes,
                                enviadoManualmente: true
                            }],
                            $slice: -50
                        }
                    }
                }
            );
            if (!actualizacion.matchedCount) {
                throw new Error('No se pudo actualizar el historial de la póliza.');
            }
        }

        res.json({ success: true, message: `Enviado por ${canal}` });
    } catch (e) {
        res.status(500).json({ error: 'Error al enviar', details: e.message });
    }
};

const calcularVistaPreviaPoliza = async (req, res) => {
    try {
        const usuario = req.user || {};
        const empresaId = usuario.empresaId || req.tenantFilter?.empresaId;
        if (!empresaId) {
            return res.status(403).json({ success: false, error: 'No se pudo determinar la empresa del usuario.' });
        }

        const body = req.body || {};
        const primaTotal = Number(body.primaTotal);
        const primaNeta = Number(body.primaNeta) || 0;
        const derechoEmision = Number(body.derechoEmision ?? body.gastosExpedicion) || 0;
        const otrosServicios = Number(body.otrosServicios ?? body.otrosServiciosContratados) || 0;
        const ivaPct = body.ivaPct === undefined ? 16 : Number(body.ivaPct);
        const duracionMeses = normalizarDuracionMeses(body.duracionMeses);
        const tiposPagoPermitidos = new Set(['anual', 'semestral', 'trimestral', 'mensual', 'contado']);
        if (!Number.isFinite(primaTotal) || primaTotal <= 0
            || !Number.isFinite(primaNeta) || primaNeta < 0
            || !Number.isFinite(derechoEmision) || derechoEmision < 0
            || !Number.isFinite(otrosServicios) || otrosServicios < 0
            || !Number.isFinite(ivaPct) || ivaPct < 0
            || !tiposPagoPermitidos.has(String(body.tipoPago || '').toLowerCase())
            || !duracionMeses || duracionMeses > 600
            || typeof body.fechaInicio !== 'string' || !body.fechaInicio.trim()) {
            return res.status(400).json({ success: false, error: 'Los importes, duración o fecha para calcular la vista previa no son válidos.' });
        }

        const subtotalDeseado = financialCalculator.roundMoney(primaTotal / (1 + ivaPct / 100));
        const recargo = body.recargo === undefined
            ? financialCalculator.roundMoney(subtotalDeseado - primaNeta - derechoEmision - otrosServicios)
            : Number(body.recargo);
        if (!Number.isFinite(recargo)) {
            return res.status(400).json({ success: false, error: 'El recargo indicado no es válido.' });
        }
        const desglose = financialCalculator.calcularDesglosePrima({
            primaNeta,
            derechoEmision,
            recargo,
            otrosServicios,
            ivaPct
        });
        const emisionEnPrimerPago = typeof body.forzarDerechoPrimerPago === 'boolean'
            ? body.forzarDerechoPrimerPago
            : body.emisionEnPrimerPago === true;
        const valoresFinancierosActuales = body.valoresFinancierosActuales || {};
        const valoresFinancierosNuevos = {
            primaTotal,
            primaNeta,
            gastosExpedicion: derechoEmision,
            recargos: recargo,
            iva: body.iva,
            otrosServiciosContratados: otrosServicios,
            montoAbono: body.montoAbono,
            primerPago: body.primerPago
        };
        const cambioImporteBase = Object.entries(valoresFinancierosNuevos).some(([campo, valorNuevo]) =>
            valoresFinancierosActuales[campo] !== undefined
            && financialCalculator.toCents(valorNuevo) !== financialCalculator.toCents(valoresFinancierosActuales[campo])
        );
        const primerReciboActual = (Array.isArray(body.recibos) ? body.recibos : []).find(recibo =>
            /^REC-1$/i.test(String(recibo.numeroRecibo || ''))
        ) || body.recibos?.[0];
        const montoPrimerReciboManual = body.montoPrimerReciboManual;
        const cambioMontoPrimerRecibo = montoPrimerReciboManual !== undefined
            && montoPrimerReciboManual !== null
            && financialCalculator.toCents(montoPrimerReciboManual)
                !== financialCalculator.toCents(primerReciboActual?.montoRecibo);
        const recalcularPagoNeto = (
            typeof body.emisionEnPrimerPagoActual === 'boolean'
            && body.emisionEnPrimerPagoActual !== emisionEnPrimerPago
        ) || cambioImporteBase || cambioMontoPrimerRecibo;
        const recibos = regenerarRecibosPendientes({
            recibosActuales: Array.isArray(body.recibos) ? body.recibos : [],
            primaTotal,
            fechaInicio: body.fechaInicio,
            tipoPago: body.tipoPago,
            duracionMeses,
            primerPago: body.primerPago,
            montoAbono: body.montoAbono,
            primaNeta,
            recargos: desglose.recargo,
            otrosServiciosContratados: otrosServicios,
            gastosExpedicion: derechoEmision,
            emisionEnPrimerPago,
            recalcularPagoNeto,
            forzarRecalculo: body.forzarRecalculo === true
        });
        const recibosPrevisualizados = body.montoPrimerReciboManual !== undefined
            && body.montoPrimerReciboManual !== null
            ? reestructurarRecibosPorPrimerMonto(recibos, primaTotal, Number(body.montoPrimerReciboManual), {
                primaNeta,
                otrosServiciosContratados: otrosServicios,
                gastosExpedicion: derechoEmision,
                recargos: desglose.recargo,
                montoAbono: body.montoAbono,
                primerPago: body.primerPago,
                emisionEnPrimerPago,
                recalcularPagoNeto
            })
            : recibos;
        const analisisImportes = analizarImportesRecibosP1(recibosPrevisualizados, primaTotal);
        const resumenFinanciero = {
            primaNeta,
            otrosServiciosContratados: otrosServicios,
            primaNetaCobrable: financialCalculator.roundMoney(primaNeta + otrosServicios),
            recargos: desglose.recargo,
            emision: derechoEmision,
            iva: desglose.iva,
            total: primaTotal
        };
        const sumaPagados = financialCalculator.roundMoney(recibos
            .filter(recibo => esReciboPagado(recibo))
            .reduce((total, recibo) => total + obtenerMontoRealRecibo(recibo), 0));
        const saldoRestante = financialCalculator.roundMoney(recibos
            .filter(recibo => ['pendiente', 'atrasado'].includes(
                String(recibo.estadoRecibo || recibo.estado || '').toLowerCase()
            ))
            .reduce((total, recibo) => total + (Number(recibo.montoRecibo) || 0), 0));
        const cuotasPendientes = recibos.filter(recibo =>
            ['pendiente', 'atrasado'].includes(String(recibo.estadoRecibo || recibo.estado || '').toLowerCase())
        ).length;
        return res.json({
            success: true,
            desglose,
            recibos: recibosPrevisualizados,
            analisisImportes,
            sumaPagados,
            saldoRestante,
            cuotasPendientes,
            resumenFinanciero
        });
    } catch (error) {
        console.error('[calcularVistaPreviaPoliza] Error:', error);
        return res.status(400).json({
            success: false,
            error: error.message || 'No fue posible calcular la vista previa financiera.'
        });
    }
};

// FASE 6: MÉTRICAS DEL DASHBOARD DE SEGUROS
const obtenerMetricasSeguros = async (req, res) => {
    try {
        const usuario = req.user || req.usuario || {};
        const empresaId = usuario.empresaId;
        const filtroTenant = req.tenantFilter ?? (empresaId ? { empresaId } : null);
        if (!filtroTenant) {
            return res.status(403).json({ success: false, error: 'No se pudo determinar la empresa del usuario.' });
        }

        const anioActual = new Date().getFullYear();
        const anioSolicitado = req.query.anio;
        const anioGrafica = anioSolicitado === undefined ? anioActual : Number(anioSolicitado);
        if (!Number.isInteger(anioGrafica) || anioGrafica < 1900 || anioGrafica > 2200) {
            return res.status(400).json({ success: false, error: 'El año seleccionado para las métricas no es válido.' });
        }

        const filtroBase = {
            ...filtroTenant,
            deletedAt: null,
            estado: { $nin: ['Cancelada', 'Renovada'] }
        };
        const esAdmin = usuario.role === 'admin' || usuario.isSuperAdmin;
        if (!esAdmin) {
            const asesorId = usuario._id || usuario.id;
            if (asesorId) filtroBase.asesorId = asesorId;
        }

        const polizas = await Poliza.find(filtroBase)
            .select('numeroPoliza cliente aseguradora estado fechas yaRenovada fechaLimiteRenovacion diasGracia recibos endosos pagos proximoPago estadoPago tipoPago primaTotal primerPago montoAbono saldoRestante moneda asesorId asesorNombre')
            .lean();
        const filtroEmisiones = { ...filtroTenant, deletedAt: null };
        if (!esAdmin) {
            const asesorId = usuario._id || usuario.id;
            if (asesorId) filtroEmisiones.asesorId = asesorId;
        }
        const polizasEmisionesIds = await Poliza.find(filtroEmisiones).distinct('_id');
        const polizasEmisiones = await Poliza.aggregate([
            { $match: { _id: { $in: polizasEmisionesIds } } },
            {
                $project: {
                    numeroPoliza: 1,
                    estado: 1,
                    'fechas.inicio': 1,
                    asesorId: 1,
                    asesor: 1,
                    nombreAsesor: 1,
                    vendedor: 1,
                    asesorNombre: 1
                }
            },
            {
                $lookup: {
                    from: Usuario.collection.name,
                    let: { asesorId: { $toString: { $ifNull: ['$asesorId', ''] } } },
                    pipeline: [
                        {
                            $match: {
                                $expr: {
                                    $eq: [{ $toString: '$_id' }, '$$asesorId']
                                }
                            }
                        },
                        { $project: { nombre: 1, name: 1, email: 1 } }
                    ],
                    as: 'asesorInfo'
                }
            },
            {
                $unwind: {
                    path: '$asesorInfo',
                    preserveNullAndEmptyArrays: true
                }
            }
        ]);
        const hoy = new Date();
        hoy.setHours(0, 0, 0, 0);
        const finMes = new Date(hoy.getFullYear(), hoy.getMonth() + 1, 0, 23, 59, 59, 999);
        const limiteVencimientos = new Date(hoy);
        limiteVencimientos.setDate(limiteVencimientos.getDate() + 30);

        const polizasFormateadas = polizas.map(p => {
            const poliza = p.toObject ? p.toObject() : p;
            if (poliza.estado === 'Renovada' || poliza.estado === 'Cancelada') return poliza;
            const estadoOriginal = poliza.estado;
            const reciboPendiente = (poliza.recibos || []).find(recibo =>
                ['pendiente', 'atrasado'].includes(
                    String(recibo.estadoRecibo || recibo.estado || '').toLowerCase()
                )
            );
            const fechaFinGraciaRecibo = obtenerFechaFinGraciaRecibo(reciboPendiente, poliza.proximoPago);
            if (fechaFinGraciaRecibo) poliza.fechaFinGraciaRecibo = fechaFinGraciaRecibo;

            const vencimiento = poliza.fechas?.vencimiento ? new Date(poliza.fechas.vencimiento) : null;
            const diasGracia = obtenerDiasGraciaPoliza(poliza);
            const fechaLimite = poliza.fechaLimiteRenovacion
                ? new Date(poliza.fechaLimiteRenovacion)
                : vencimiento && new Date(vencimiento.getTime() + diasGracia * 86400000);

            if (poliza.yaRenovada === true && poliza.estado !== 'Cancelada') {
                poliza.estado = vencimiento && hoy > vencimiento ? 'Renovada' : 'Activa';
            } else if (vencimiento && poliza.estado !== 'Cancelada' && poliza.estado !== 'Renovada') {
                if (hoy > vencimiento && fechaLimite && hoy <= fechaLimite) {
                    poliza.estado = 'PendienteRenovacion';
                } else if (fechaLimite && hoy > fechaLimite) {
                    poliza.estado = 'Vencida';
                }
            }

            const fechaPago = fechaFinGraciaRecibo;
            if (poliza.yaRenovada !== true && estadoOriginal === 'Activa' && fechaPago && !Number.isNaN(fechaPago.getTime())
                && fechaPago < hoy && poliza.estadoPago !== 'pagado_completo') {
                poliza.estado = 'Vencida';
                poliza.tipoUrgencia = 'pago_vencido';
                poliza.fechaUrgencia = fechaPago;
            }

            if (fechaLimite) poliza.fechaLimiteRenovacion = fechaLimite;
            return poliza;
        });

        const activas = polizasFormateadas.filter(p => p.estado === 'Activa').length;
        const pendientesRenovacionPolizas = polizasFormateadas.filter(p => p.estado === 'PendienteRenovacion');
        const renovacionesUrgentes = pendientesRenovacionPolizas
            .sort((a, b) => new Date(a.fechaLimiteRenovacion) - new Date(b.fechaLimiteRenovacion))
            .slice(0, 10);
        const urgencias = [
            ...renovacionesUrgentes.map(poliza => ({ ...poliza, tipoUrgencia: 'renovacion' })),
            ...polizasFormateadas.filter(poliza => poliza.tipoUrgencia === 'pago_vencido')
        ]
            .sort((a, b) => new Date(a.fechaUrgencia || a.fechaLimiteRenovacion) - new Date(b.fechaUrgencia || b.fechaLimiteRenovacion))
            .slice(0, 10);
        const porVencer = polizasFormateadas.filter(p => {
            const vencimiento = p.fechas?.vencimiento ? new Date(p.fechas.vencimiento) : null;
            return p.yaRenovada !== true && p.estado !== 'Cancelada'
                && vencimiento && vencimiento >= hoy && vencimiento <= limiteVencimientos;
        }).length;
        const pagosPendientes = polizasFormateadas.filter(p =>
            p.estado !== 'Cancelada' && p.estadoPago !== 'pagado_completo'
            && p.fechaFinGraciaRecibo && new Date(p.fechaFinGraciaRecibo) < hoy
        ).length;

        let totalRecaudado = 0;
        polizasFormateadas.forEach(p => {
            totalRecaudado += (p.pagos || []).reduce((total, pago) =>
                total + (pago.estado === 'pagado' ? Number(pago.monto) || 0 : 0), 0);
        });

        let proyeccionCobranza = 0;
        let proyeccionCobranzaMXN = 0;
        let proyeccionCobranzaUSD = 0;
        const mesActual = new Date().getMonth();
        const añoActual = new Date().getFullYear();

        polizas.forEach(poliza => {
            if (poliza.estado === 'Cancelada' || poliza.estado === 'Renovada') return;
            const moneda = poliza.moneda === 'USD' ? 'USD' : 'MXN';
            const sumarProyeccion = monto => {
                const importe = Number(monto) || 0;
                proyeccionCobranza += importe;
                if (moneda === 'USD') {
                    proyeccionCobranzaUSD += importe;
                } else {
                    proyeccionCobranzaMXN += importe;
                }
            };

            if (poliza.recibos && poliza.recibos.length > 0) {
                poliza.recibos.forEach(recibo => {
                    const estadoR = (recibo.estadoRecibo || recibo.estado || '').toLowerCase();

                    if (estadoR === 'pendiente') {
                        const fechaR = obtenerFechaFinGraciaRecibo(recibo);
                        if (fechaR && fechaR.getMonth() === mesActual && fechaR.getFullYear() === añoActual) {
                            sumarProyeccion(
                                recibo.montoRecibo || poliza.montoAbono || (poliza.primaTotal / 12) || 0
                            );
                        }
                    }
                });
            } else if (poliza.proximoPago) {
                const fechaPago = new Date(poliza.proximoPago);
                if (fechaPago.getMonth() === mesActual && fechaPago.getFullYear() === añoActual) {
                    sumarProyeccion(
                        poliza.montoAbono || poliza.saldoRestante || poliza.primaTotal || 0
                    );
                }
            }
        });

        const metricas = {
            activas,
            pendientesRenovacion: pendientesRenovacionPolizas.length,
            porVencer,
            pagosPendientes,
            totalRecaudado,
            proyeccionCobranza,
            proyeccionCobranzaMes: proyeccionCobranza,
            proyeccionCobranzaMXN,
            proyeccionCobranzaUSD,
            renovacionesUrgentes,
            cobranzaResumen: crearResumenCobranzaDashboard(polizasFormateadas)
        };

        const filtro = req.query.filtroTiempo || 'mensual';
        const fechaActual = new Date();
        const currentMonth = fechaActual.getMonth();
        const labels = filtro === 'semanal'
            ? ['Semana 1', 'Semana 2', 'Semana 3', 'Semana 4', 'Semana 5']
            : filtro === 'diario'
                ? Array.from({ length: 31 }, (_, index) => String(index + 1))
                : ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
        const cobrado = Array(labels.length).fill(0);
        const pendiente = Array(labels.length).fill(0);
        const polizasMes = Array(labels.length).fill(0);
        const polizasPorPeriodoAsesor = {};
        const numeroPagosPorTipo = { mensual: 12, trimestral: 4, semestral: 2, anual: 1, contado: 1 };
        const obtenerIndicePeriodo = fecha => {
            if (!fecha || Number.isNaN(fecha.getTime())) return -1;
            if (filtro === 'mensual') {
                return fecha.getFullYear() === anioGrafica ? fecha.getMonth() : -1;
            }
            if (fecha.getFullYear() !== anioGrafica || fecha.getMonth() !== currentMonth) return -1;
            if (filtro === 'semanal') return Math.min(Math.ceil(fecha.getDate() / 7) - 1, 4);
            if (filtro === 'diario') return fecha.getDate() - 1;
            return -1;
        };

        const polizasAuditoriaPorMes = Array.from({ length: polizasMes.length }, () => []);
        polizasEmisiones.forEach(poliza => {
            if (String(poliza.estado || '').trim().toLowerCase() === 'cancelada') return;

            const fechaInicio = poliza.fechas?.inicio ? new Date(poliza.fechas.inicio) : null;
            const indiceInicio = obtenerIndicePeriodo(fechaInicio);
            if (indiceInicio >= 0) {
                polizasMes[indiceInicio] += 1;
                const nombreValido = valor => {
                    const nombre = String(valor || '').trim();
                    return nombre && nombre.toLocaleLowerCase('es') !== 'general' ? nombre : '';
                };
                const nombreUsuario = nombreValido(poliza.asesorInfo?.nombre)
                    || nombreValido(poliza.asesorInfo?.name);
                const nombrePoliza = [
                    poliza.asesor,
                    poliza.nombreAsesor,
                    poliza.vendedor,
                    poliza.asesorNombre
                ].map(nombreValido).find(Boolean);
                const prefijoCorreo = nombreValido(poliza.asesorInfo?.email?.split('@')[0]);
                const asesor = nombreUsuario || nombrePoliza || prefijoCorreo || 'General';
                polizasPorPeriodoAsesor[asesor] ||= Array(labels.length).fill(0);
                polizasPorPeriodoAsesor[asesor][indiceInicio] += 1;
                polizasAuditoriaPorMes[indiceInicio].push({
                    numeroPoliza: poliza.numeroPoliza || '',
                    fechaInicio: fechaInicio.toISOString(),
                    estado: poliza.estado || ''
                });
            }
        });

        polizas.forEach(poliza => {
            if (poliza.estado === 'Cancelada') return;

            if (!Array.isArray(poliza.recibos)) poliza.recibos = [];
            const recibos = poliza.recibos;
            if (recibos.length > 0) {
                recibos.forEach((recibo, index) => {
                    const estadoRecibo = recibo.liquidadoConAjuste === true
                        ? 'pagado'
                        : String(recibo.estadoRecibo || recibo.estado || '').toLowerCase();
                    if (estadoRecibo !== 'pagado' && estadoRecibo !== 'pendiente') return;

                    const fechaRecibo = recibo.fechaVencimientoRecibo || recibo.fechaVencimiento;
                    const fechaVencimiento = fechaRecibo ? new Date(fechaRecibo) : null;
                    const indicePeriodo = obtenerIndicePeriodo(fechaVencimiento);
                    if (indicePeriodo < 0) return;

                    const numeroPagos = numeroPagosPorTipo[poliza.tipoPago] || 1;
                    const importeConfigurado = index === 0
                        ? Number(poliza.primerPago) || 0
                        : Number(poliza.montoAbono) || 0;
                    const importeAlternativo = importeConfigurado || (Number(poliza.primaTotal) || 0) / numeroPagos;
                    const importeRecibo = Number(recibo.montoRecibo);
                    const monto = Number.isFinite(importeRecibo) && importeRecibo > 0
                        ? importeRecibo
                        : importeAlternativo;
                    if (estadoRecibo === 'pagado') {
                        cobrado[indicePeriodo] += recibo.liquidadoConAjuste === true
                            ? obtenerMontoRealRecibo(recibo)
                            : monto;
                    }
                    if (estadoRecibo === 'pendiente') pendiente[indicePeriodo] += monto;
                });
                return;
            }

            (poliza.pagos || []).forEach(pago => {
                if (String(pago.estado || '').toLowerCase() !== 'pagado' || !pago.fechaPago) return;
                const fechaPago = new Date(pago.fechaPago);
                const indicePeriodo = obtenerIndicePeriodo(fechaPago);
                if (indicePeriodo >= 0) cobrado[indicePeriodo] += Number(pago.monto) || 0;
            });

            if (poliza.proximoPago) {
                const fechaPagoPendiente = obtenerFechaFinGraciaRecibo(
                    { estadoRecibo: 'pendiente', fechaVencimientoRecibo: poliza.proximoPago }
                );
                const indicePeriodo = obtenerIndicePeriodo(fechaPagoPendiente);
                if (indicePeriodo >= 0) {
                    const numeroPagos = numeroPagosPorTipo[poliza.tipoPago] || 1;
                    pendiente[indicePeriodo] += Number(poliza.montoAbono)
                        || Number(poliza.saldoRestante)
                        || (Number(poliza.primaTotal) || 0) / numeroPagos;
                }
            }
        });

        const graficas = { labels, cobrado, pendiente, polizasMes, polizasPorPeriodoAsesor };

        res.json({
            success: true,
            proyeccionCobranza,
            metricas,
            graficas,
            detalles: { renovacionesUrgentes, urgencias }
        });
    } catch (error) {
        console.error('[RESCUE ERROR DASHBOARD]:', error);
        res.status(500).json({ error: 'Error al obtener métricas', details: error.message });
    }
};

// ENDPOINT: Migración de fechas para el calendario (Temporal)
const migrarFechasAgenda = async (req, res) => {
    try {
        const empresaId = req.user.empresaId;
        const userRole = req.user.role;

        // Verificar que el usuario sea admin
        if (userRole !== 'admin') {
            return res.status(403).json({ 
                error: 'Acceso denegado. Solo administradores pueden ejecutar esta migración.' 
            });
        }

        // Buscar todas las pólizas de la empresa
        const polizas = await Poliza.find({ empresaId, deletedAt: null });
        
        let polizasActualizadas = 0;

        for (const poliza of polizas) {
            let actualizada = false;

            // Convertir fechas.vencimiento si es string
            if (poliza.fechas && poliza.fechas.vencimiento) {
                if (typeof poliza.fechas.vencimiento === 'string') {
                    const fechaVencimiento = new Date(poliza.fechas.vencimiento);
                    if (!isNaN(fechaVencimiento.getTime())) {
                        poliza.fechas.vencimiento = fechaVencimiento;
                        actualizada = true;
                    }
                }
            }

            // Convertir proximoPago si es string
            if (poliza.proximoPago) {
                if (typeof poliza.proximoPago === 'string') {
                    const proximoPago = new Date(poliza.proximoPago);
                    if (!isNaN(proximoPago.getTime())) {
                        poliza.proximoPago = proximoPago;
                        actualizada = true;
                    }
                }
            }

            // Si proximoPago no existe pero hay tipoPago, establecer fecha por defecto
            if (!poliza.proximoPago && poliza.tipoPago) {
                const fechaInicio = poliza.fechas?.inicio ? new Date(poliza.fechas.inicio) : new Date();
                if (!isNaN(fechaInicio.getTime())) {
                    poliza.proximoPago = calcularProximoPago(fechaInicio, poliza.tipoPago);
                    actualizada = true;
                }
            }

            // Guardar si hubo cambios
            if (actualizada) {
                await poliza.save();
                polizasActualizadas++;
            }
        }

        res.json({
            success: true,
            message: `Migración completada. ${polizasActualizadas} pólizas actualizadas de ${polizas.length} totales.`,
            polizasActualizadas,
            polizasTotales: polizas.length
        });
    } catch (error) {
        res.status(500).json({ error: 'Error al ejecutar migración de fechas', details: error.message });
    }
};

// ENDPOINT: Obtener eventos de pólizas para el calendario (Módulo de Seguros)
const obtenerMetricasDashboardPredictivo = async (req, res) => {
    try {
        const usuario = req.user || {};
        const empresaId = usuario.empresaId || req.tenantFilter?.empresaId;
        if (!empresaId) {
            return res.status(403).json({ success: false, error: 'No se pudo determinar la empresa del usuario.' });
        }
        const filtroBase = {
            ...(req.tenantFilter || { empresaId }),
            deletedAt: null
        };
        if (!req.tenantFilter?.empresaId) filtroBase.empresaId = empresaId;
        const esAdmin = usuario.role === 'admin' || usuario.isSuperAdmin === true;
        if (!esAdmin) {
            const asesorId = usuario._id || usuario.id;
            if (!mongoose.Types.ObjectId.isValid(asesorId)) {
                return res.status(403).json({ success: false, error: 'No se pudo determinar el asesor del usuario.' });
            }
            filtroBase.asesorId = new mongoose.Types.ObjectId(asesorId);
        }

        const hoy = new Date();
        hoy.setHours(0, 0, 0, 0);
        const sumarDias = dias => {
            const fecha = new Date(hoy);
            fecha.setDate(fecha.getDate() + dias);
            return fecha;
        };
        const fecha30 = sumarDias(30);
        const fecha60 = sumarDias(60);
        const fecha90 = sumarDias(90);
        const nombreAsesorValido = campo => ({
            $let: {
                vars: {
                    nombre: {
                        $trim: {
                            input: {
                                $convert: {
                                    input: campo,
                                    to: 'string',
                                    onError: '',
                                    onNull: ''
                                }
                            }
                        }
                    }
                },
                in: {
                    $cond: [
                        {
                            $and: [
                                { $ne: ['$$nombre', ''] },
                                { $ne: [{ $toLower: '$$nombre' }, 'general'] }
                            ]
                        },
                        '$$nombre',
                        null
                    ]
                }
            }
        });
        const nombreAsesorResuelto = [
            nombreAsesorValido('$asesorInfo.nombre'),
            nombreAsesorValido('$asesorInfo.name'),
            nombreAsesorValido('$asesor'),
            nombreAsesorValido('$nombreAsesor'),
            nombreAsesorValido('$vendedor'),
            nombreAsesorValido('$asesorNombre'),
            nombreAsesorValido({
                $arrayElemAt: [
                    {
                        $split: [
                            {
                                $convert: {
                                    input: '$asesorInfo.email',
                                    to: 'string',
                                    onError: '',
                                    onNull: ''
                                }
                            },
                            '@'
                        ]
                    },
                    0
                ]
            })
        ].reduceRight((fallback, candidato) => ({ $ifNull: [candidato, fallback] }), 'General');
        const pipeline = [
            { $match: filtroBase },
            {
                $facet: {
                    proyeccion: [
                        {
                            $project: {
                                moneda: { $ifNull: ['$moneda', 'MXN'] },
                                partidas: {
                                    $cond: [
                                        { $gt: [{ $size: { $ifNull: ['$recibos', []] } }, 0] },
                                        {
                                            $map: {
                                                input: { $ifNull: ['$recibos', []] },
                                                as: 'recibo',
                                                in: {
                                                    fecha: {
                                                        $convert: {
                                                            input: {
                                                                $ifNull: [
                                                                    '$$recibo.fechaFinGraciaRecibo',
                                                                    {
                                                                        $add: [{
                                                                            $convert: {
                                                                                input: {
                                                                                    $ifNull: [
                                                                                        '$$recibo.fechaVencimientoRecibo',
                                                                                        '$$recibo.fechaVencimiento'
                                                                                    ]
                                                                                },
                                                                                to: 'date',
                                                                                onError: null,
                                                                                onNull: null
                                                                            }
                                                                        }, DIAS_GRACIA_RECIBO_MS]
                                                                    }
                                                                ]
                                                            },
                                                            to: 'date',
                                                            onError: null,
                                                            onNull: null
                                                        }
                                                    },
                                                    monto: {
                                                        $cond: [
                                                            { $eq: [{ $ifNull: ['$$recibo.liquidadoConAjuste', false] }, true] },
                                                            {
                                                                $ifNull: [
                                                                    '$$recibo.montoPagado',
                                                                    { $ifNull: ['$$recibo.montoRecibo', 0] }
                                                                ]
                                                            },
                                                            { $ifNull: ['$$recibo.montoRecibo', 0] }
                                                        ]
                                                    },
                                                    estado: {
                                                        $toLower: {
                                                            $ifNull: ['$$recibo.estadoRecibo', '$$recibo.estado']
                                                        }
                                                    }
                                                }
                                            }
                                        },
                                        {
                                            $cond: [
                                                { $ne: [{ $ifNull: ['$proximoPago', null] }, null] },
                                                [{
                                                    fecha: {
                                                        $convert: {
                                                            input: {
                                                                $add: [{
                                                                    $convert: {
                                                                        input: '$proximoPago',
                                                                        to: 'date',
                                                                        onError: null,
                                                                        onNull: null
                                                                    }
                                                                }, DIAS_GRACIA_RECIBO_MS]
                                                            },
                                                            to: 'date',
                                                            onError: null,
                                                            onNull: null
                                                        }
                                                    },
                                                    monto: {
                                                        $cond: [
                                                            { $gt: [{ $ifNull: ['$montoAbono', 0] }, 0] },
                                                            '$montoAbono',
                                                            {
                                                                $cond: [
                                                                    { $gt: [{ $ifNull: ['$saldoRestante', 0] }, 0] },
                                                                    '$saldoRestante',
                                                                    { $ifNull: ['$primaTotal', 0] }
                                                                ]
                                                            }
                                                        ]
                                                    },
                                                    estado: 'pendiente'
                                                }],
                                                []
                                            ]
                                        }
                                    ]
                                }
                            }
                        },
                        { $unwind: '$partidas' },
                        {
                            $match: {
                                $expr: {
                                    $and: [
                                        { $ne: ['$partidas.fecha', null] },
                                        { $lte: ['$partidas.fecha', fecha90] },
                                        { $not: [{ $in: ['$partidas.estado', ['pagado', 'cancelado']] }] }
                                    ]
                                }
                            }
                        },
                        {
                            $group: {
                                _id: '$moneda',
                                dias30: {
                                    $sum: { $cond: [{ $lte: ['$partidas.fecha', fecha30] }, '$partidas.monto', 0] }
                                },
                                dias60: {
                                    $sum: { $cond: [{ $lte: ['$partidas.fecha', fecha60] }, '$partidas.monto', 0] }
                                },
                                dias90: { $sum: '$partidas.monto' }
                            }
                        },
                        {
                            $project: {
                                _id: 0,
                                moneda: '$_id',
                                dias30: 1,
                                dias60: 1,
                                dias90: 1
                            }
                        },
                        { $sort: { moneda: 1 } }
                    ],
                    renovaciones: [
                        {
                            $match: {
                                'fechas.vencimiento': { $gte: hoy, $lte: fecha60 }
                            }
                        },
                        {
                            $project: {
                                estado: {
                                    $toLower: {
                                        $ifNull: [
                                            '$estadoRenovacion',
                                            { $ifNull: [{ $arrayElemAt: ['$renovaciones.estadoRenovacion', -1] }, '$estado'] }
                                        ]
                                    }
                                }
                            }
                        },
                        {
                            $project: {
                                categoria: {
                                    $switch: {
                                        branches: [
                                            { case: { $in: ['$estado', ['renovada', 'renovado', 'completada', 'completado']] }, then: 'Renovada' },
                                            { case: { $in: ['$estado', ['cancelada', 'cancelado']] }, then: 'Cancelada' },
                                            { case: { $in: ['$estado', ['contactado', 'contactada']] }, then: 'Contactado' }
                                        ],
                                        default: 'En Proceso'
                                    }
                                }
                            }
                        },
                        { $group: { _id: '$categoria', total: { $sum: 1 } } }
                    ],
                    aseguradoras: [
                        { $match: { estado: { $regex: /^activa$/i } } },
                        {
                            $group: {
                                _id: {
                                    aseguradora: { $ifNull: ['$aseguradora', 'Sin aseguradora'] },
                                    moneda: { $ifNull: ['$moneda', 'MXN'] }
                                },
                                primaTotal: { $sum: { $ifNull: ['$primaTotal', 0] } },
                                polizas: { $sum: 1 }
                            }
                        },
                        { $sort: { primaTotal: -1, '_id.aseguradora': 1, '_id.moneda': 1 } },
                        {
                            $project: {
                                _id: 0,
                                aseguradora: '$_id.aseguradora',
                                moneda: '$_id.moneda',
                                primaTotal: 1,
                                polizas: 1
                            }
                        }
                    ],
                    asesores: [
                        {
                            $lookup: {
                                from: Usuario.collection.name,
                                let: {
                                    asesorId: { $toString: { $ifNull: ['$asesorId', ''] } }
                                },
                                pipeline: [
                                    {
                                        $match: {
                                            $expr: {
                                                $eq: [{ $toString: '$_id' }, '$$asesorId']
                                            }
                                        }
                                    },
                                    { $project: { nombre: 1, name: 1, email: 1 } }
                                ],
                                as: 'asesorInfo'
                            }
                        },
                        {
                            $unwind: {
                                path: '$asesorInfo',
                                preserveNullAndEmptyArrays: true
                            }
                        },
                        {
                            $addFields: {
                                nombreAsesorResuelto
                            }
                        },
                        {
                            $group: {
                                _id: {
                                    asesor: { $toString: { $ifNull: ['$asesorId', '$nombreAsesorResuelto'] } },
                                    moneda: { $ifNull: ['$moneda', 'MXN'] }
                                },
                                asesor: { $first: '$nombreAsesorResuelto' },
                                primaGestionada: { $sum: { $ifNull: ['$primaTotal', 0] } },
                                polizasAsignadas: { $sum: 1 }
                            }
                        },
                        { $sort: { primaGestionada: -1, asesor: 1, '_id.moneda': 1 } },
                        {
                            $project: {
                                _id: 0,
                                asesorId: '$_id.asesor',
                                asesor: 1,
                                moneda: '$_id.moneda',
                                primaGestionada: 1,
                                polizasAsignadas: 1
                            }
                        }
                    ]
                }
            }
        ];
        const [result = {}] = await Poliza.aggregate(pipeline);
        const renovaciones = { 'En Proceso': 0, Contactado: 0, Renovada: 0, Cancelada: 0 };
        for (const item of result.renovaciones || []) renovaciones[item._id] = item.total;
        return res.json({
            success: true,
            proyeccionCobranza: result.proyeccion || [],
            prediccionRenovaciones: renovaciones,
            distribucionAseguradoras: result.aseguradoras || [],
            rendimientoAsesores: result.asesores || []
        });
    } catch (error) {
        console.error('[obtenerMetricasDashboardPredictivo] Error:', error);
        return res.status(500).json({
            success: false,
            error: 'No fue posible calcular las métricas predictivas del dashboard.'
        });
    }
};

const obtenerEventosAgenda = async (req, res) => {
    try {
        const empresaId = req.user.empresaId;
        const userRole = req.user.role;
        const userId = req.user._id || req.user.id;

        // Construir filtro base con RBAC
        let filtroBase = { empresaId, deletedAt: null };
        
        // RBAC: Si el usuario no es admin, filtrar por asesorId
        if (userRole !== 'admin') {
            filtroBase.asesorId = userId;
        }

        // Buscar todas las pólizas activas
        const polizas = await Poliza.find(filtroBase).lean();

        const eventos = [];

        polizas.forEach(poliza => {
            // Evento de Vencimiento
            if (poliza.fechas && poliza.fechas.vencimiento) {
                const fechaVencimiento = new Date(poliza.fechas.vencimiento);
                eventos.push({
                    id: `vencimiento-${poliza._id}`,
                    title: `VENCE: ${poliza.cliente || 'N/A'}`,
                    start: fechaVencimiento.toISOString().split('T')[0],
                    backgroundColor: '#dc3545',
                    borderColor: '#dc3545',
                    allDay: true,
                    extendedProps: {
                        tipo: 'vencimiento',
                        polizaId: poliza._id,
                        cliente: poliza.cliente,
                        aseguradora: poliza.aseguradora
                    }
                });
            }

            // Eventos de Pagos Recurrentes
            if (poliza.proximoPago && poliza.tipoPago) {
                const fechaVencimiento = poliza.fechas && poliza.fechas.vencimiento ? new Date(poliza.fechas.vencimiento) : null;
                const fechaLimite = fechaVencimiento ? new Date(fechaVencimiento) : new Date();
                
                // Si no hay vencimiento, proyectar máximo 12 meses al futuro
                if (!fechaVencimiento) {
                    fechaLimite.setMonth(fechaLimite.getMonth() + 12);
                }

                let fechaIterada = new Date(poliza.proximoPago);
                let index = 0;

                // Determinar incremento según tipo de pago
                const mesesIncremento = obtenerIntervaloMeses(poliza.tipoPago);

                // Calcular monto fraccionado como fallback
                const cantidadRecibos = obtenerNumeroRecibosPorTipo(
                    poliza.tipoPago,
                    poliza.duracionMeses
                );
                const montoFraccionado = (poliza.primaTotal || 0) / cantidadRecibos;

                // Bucle para generar pagos recurrentes
                // Condición ESTRICTAMENTE MENOR (<) para no generar pago en fecha de vencimiento
                const limiteEventos = String(poliza.tipoPago).toLowerCase() === 'contado' ? 1 : 100;
                while (fechaIterada < fechaLimite && index < limiteEventos) { // Límite de seguridad: 100 iteraciones
                    // Determinar monto del pago según si es el primer pago o subsecuente
                    let montoPagoCalculado = montoFraccionado;
                    
                    if (index === 0) {
                        // Primer pago: usar campo primerPago si existe y es mayor a 0
                        if (poliza.primerPago && poliza.primerPago > 0) {
                            montoPagoCalculado = poliza.primerPago;
                        }
                    } else {
                        // Pagos subsecuentes: usar campo montoAbono si existe y es mayor a 0
                        if (poliza.montoAbono && poliza.montoAbono > 0) {
                            montoPagoCalculado = poliza.montoAbono;
                        }
                    }

                    const fechaPagoClave = fechaIterada.toISOString().split('T')[0];
                    const reciboAgenda = (poliza.recibos || []).find(recibo => {
                        const fechaRecibo = recibo.fechaVencimientoRecibo || recibo.fechaVencimiento;
                        if (!fechaRecibo) return false;
                        const fechaReciboParseada = new Date(fechaRecibo);
                        return !Number.isNaN(fechaReciboParseada.getTime())
                            && fechaReciboParseada.toISOString().split('T')[0] === fechaPagoClave;
                    });
                    const montoPago = reciboAgenda
                        ? obtenerMontoRecibo(reciboAgenda, poliza)
                        : montoPagoCalculado;
                    const montoAlternativo = reciboAgenda
                        ? obtenerMontoAlternativoRecibo(reciboAgenda, poliza)
                        : null;

                    eventos.push({
                        id: `pago-${poliza._id}_${index}`,
                        title: `COBRO: ${poliza.cliente || 'N/A'}`,
                        start: fechaIterada.toISOString().split('T')[0],
                        backgroundColor: '#ffc107',
                        borderColor: '#ffc107',
                        textColor: '#000',
                        allDay: true,
                        extendedProps: {
                            tipo: 'pago',
                            polizaId: poliza._id,
                            cliente: poliza.cliente,
                            montoPago: montoPago,
                            montoAlternativo,
                            moneda: poliza.moneda || 'MXN',
                            tipoPago: poliza.tipoPago
                        }
                    });

                    // Incrementar fecha según tipo de pago
                    fechaIterada = sumarMesesSeguro(fechaIterada, mesesIncremento);
                    index++;
                }
            }
        });

        res.json({
            success: true,
            eventos
        });
    } catch (error) {
        res.status(500).json({ error: 'Error al obtener eventos de agenda', details: error.message });
    }
};

// ENDPOINT: Renovar pago (actualizar fechaProximoPago al siguiente ciclo)
const renovarPago = async (req, res) => {
    try {
        const { id } = req.params;
        const empresaId = req.user.empresaId;
        
        // Buscar póliza
        const poliza = await Poliza.findOne({ _id: id, empresaId, deletedAt: null });
        
        if (!poliza) {
            return res.status(404).json({ error: 'Póliza no encontrada o no pertenece a tu empresa' });
        }
        
        // Calcular monto del pago según tipoPago
        let montoPago = poliza.primaTotal || 0;
        switch (poliza.tipoPago) {
            case 'mensual':
                montoPago = montoPago / 12;
                break;
            case 'trimestral':
                montoPago = montoPago / 4;
                break;
            case 'semestral':
                montoPago = montoPago / 2;
                break;
            case 'anual':
            default:
                montoPago = montoPago;
                break;
        }
        
        // Crear registro de pago en el historial
        const nuevoPago = {
            fechaPago: new Date(),
            monto: montoPago,
            estado: 'pagado',
            metodoPago: 'pago_rapido'
        };
        
        // Agregar pago al array
        if (!poliza.pagos) {
            poliza.pagos = [];
        }
        poliza.pagos.push(nuevoPago);
        
        // Calcular nuevo próximo pago basado en la fecha actual o el próximo pago existente
        const fechaBase = poliza.proximoPago || new Date();
        const nuevoProximoPago = calcularProximoPago(fechaBase, poliza.tipoPago);
        
        // Actualizar póliza
        poliza.proximoPago = nuevoProximoPago;
        await poliza.save();
        
        res.json({ 
            success: true, 
            message: 'Próximo pago renovado correctamente', 
            poliza,
            nuevoProximoPago: nuevoProximoPago,
            pagoRegistrado: nuevoPago
        });
    } catch (error) {
        console.error('[renovarPago] Error:', error);
        res.status(500).json({ error: 'Error al renovar pago', details: error.message });
    }
};

function extraerReferenciasDriveComprobante(item) {
    const ids = new Set();
    const urls = new Set();
    if (!item) return { ids, urls };
    for (const archivo of item.archivosComprobante || []) {
        if (archivo.driveFileId) ids.add(String(archivo.driveFileId));
        if (archivo.url) urls.add(String(archivo.url));
    }
    for (const campo of ['reciboUrl', 'comprobante', 'comprobantes']) {
        const valores = Array.isArray(item[campo]) ? item[campo] : [item[campo]];
        for (const valor of valores) {
            if (typeof valor !== 'string' || !valor) continue;
            urls.add(valor);
            const coincidencias = valor.matchAll(/\/(?:comprobantes-drive|documentos-drive)\/([a-zA-Z0-9_-]+)/g);
            for (const coincidencia of coincidencias) ids.add(coincidencia[1]);
        }
    }
    return { ids, urls };
}

function combinarReferenciasComprobante(...referencias) {
    return referencias.reduce((resultado, referencia) => {
        for (const id of referencia.ids) resultado.ids.add(id);
        for (const url of referencia.urls) resultado.urls.add(url);
        return resultado;
    }, { ids: new Set(), urls: new Set() });
}

function desligarReferenciasComprobante(item, referencias) {
    if (!item) return;
    const coincide = valor => typeof valor === 'string'
        && (referencias.urls.has(valor)
            || [...referencias.ids].some(id => valor.includes(`/comprobantes-drive/${id}`)
                || valor.includes(`/documentos-drive/${id}`)));
    item.archivosComprobante = (item.archivosComprobante || []).filter(archivo =>
        !referencias.ids.has(String(archivo.driveFileId || ''))
        && !coincide(archivo.url)
    );
    item.comprobantes = (item.comprobantes || []).filter(url => !coincide(url));
    if (coincide(item.comprobante)) item.comprobante = null;
    if (coincide(item.reciboUrl)) item.reciboUrl = null;
}

function quitarTodasReferenciasComprobante(item) {
    if (!item) return;
    item.archivosComprobante = [];
    item.comprobantes = [];
    item.comprobante = null;
    item.reciboUrl = null;
}

async function procesarPapeleraComprobantesDrive(poliza, fileIds) {
    const detalles = [];
    for (const driveFileId of new Set(fileIds)) {
        try {
            const idEscapado = String(driveFileId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const comprobanteRegex = new RegExp(`/(?:comprobantes-drive|documentos-drive)/${idEscapado}(?:$|[?#])`);
            const documentoRegex = comprobanteRegex;
            const referenciasActivas = await Poliza.countDocuments({
                empresaId: poliza.empresaId,
                deletedAt: null,
                $or: [
                    { documentoDriveId: driveFileId },
                    { 'documentosDrive.driveFileId': driveFileId },
                    { 'documentosDrive.url': documentoRegex },
                    { 'recibos.archivosComprobante.driveFileId': driveFileId },
                    { 'recibos.archivosComprobante.url': comprobanteRegex },
                    { 'recibos.reciboUrl': comprobanteRegex },
                    { 'recibos.comprobante': comprobanteRegex },
                    { 'recibos.comprobantes': comprobanteRegex },
                    { 'endosos.archivosComprobante.driveFileId': driveFileId },
                    { 'endosos.archivosComprobante.url': comprobanteRegex },
                    { 'endosos.reciboUrl': comprobanteRegex },
                    { 'endosos.comprobante': comprobanteRegex },
                    { 'endosos.comprobantes': comprobanteRegex },
                    { 'pagos.archivosComprobante.driveFileId': driveFileId },
                    { 'pagos.archivosComprobante.url': comprobanteRegex },
                    { 'pagos.reciboUrl': comprobanteRegex },
                    { 'pagos.comprobante': comprobanteRegex },
                    { 'pagos.comprobantes': comprobanteRegex }
                ]
            });
            if (referenciasActivas > 0) {
                console.info('[Drive pólizas]', {
                    event: 'reused_keep',
                    polizaId: String(poliza._id),
                    driveFileId,
                    polizasConReferencia: referenciasActivas
                });
                detalles.push({ driveFileId, status: 'reused_keep', polizasConReferencia: referenciasActivas });
                continue;
            }
            await comprobanteStorageService.mandarArchivoPapelera(driveFileId);
            console.info('[Drive pólizas]', {
                event: 'trashed',
                polizaId: String(poliza._id),
                driveFileId
            });
            detalles.push({ driveFileId, status: 'trashed' });
        } catch (error) {
            const message = mensajeDriveSeguro(error);
            console.error('[Drive pólizas]', {
                event: 'trash_error',
                polizaId: String(poliza._id),
                driveFileId,
                code: error.code || error.response?.status || null,
                message
            });
            detalles.push({ driveFileId, status: 'trash_error', error: message });
        }
    }
    const driveStatus = detalles.some(detalle => detalle.status === 'trash_error')
        ? 'trash_error'
        : detalles.some(detalle => detalle.status === 'trashed')
            ? 'trashed'
            : detalles.length ? 'reused_keep' : 'skipped';
    return { driveStatus, driveDetails: detalles };
}

function registrarHistorialPagoRevertido(poliza, recibo, userId, texto) {
    if (!Array.isArray(poliza.historialComentarios)) poliza.historialComentarios = [];
    const evento = { texto, gestor: userId, tipo: 'sistema', fecha: new Date() };
    poliza.historialComentarios.push(evento);
    if (recibo) {
        if (!Array.isArray(recibo.historialComentarios)) recibo.historialComentarios = [];
        recibo.historialComentarios.push(evento);
    }
}

function recalcularSaldoPolizaDespuesDeReversion(poliza) {
    const recibos = [...(poliza.recibos || []), ...(poliza.endosos || [])];
    const pendientes = recibos.filter(recibo =>
        ['pendiente', 'atrasado'].includes(
            String(recibo.estadoRecibo || recibo.estado || '').toLowerCase()
        )
    );
    poliza.saldoRestante = pendientes.reduce(
        (total, recibo) => total + Math.max(
            0,
            (Number(recibo.montoRecibo) || 0) - (Number(recibo.montoPagado) || 0)
        ),
        0
    );
    poliza.saldoPendiente = poliza.saldoRestante;
    poliza.proximoPago = pendientes
        .map(recibo => recibo.fechaVencimientoRecibo || recibo.fechaVencimiento)
        .filter(Boolean)
        .sort((a, b) => new Date(a) - new Date(b))[0] || null;
    poliza.estadoPago = recibos.some(recibo =>
        String(recibo.estadoRecibo || recibo.estado || '').toLowerCase() === 'pagado'
    ) ? 'al_corriente' : 'pendiente';
}

// ENDPOINT: Eliminar pago específico del historial
const eliminarPago = async (req, res) => {
    try {
        const { id, pagoIndex } = req.params;
        const empresaId = req.user.empresaId;
        
        const poliza = await Poliza.findOne({ _id: id, empresaId, deletedAt: null });
        
        if (!poliza) {
            return res.status(404).json({ error: 'Póliza no encontrada' });
        }
        const userId = req.user?._id || req.usuario?._id;
        const driveIdsDesligados = new Set();
        const indiceReciboSolicitado = req.params.reciboIndex ?? req.body?.reciboIndex;
        if (indiceReciboSolicitado !== undefined && indiceReciboSolicitado !== null) {
            const indiceRecibo = Number(indiceReciboSolicitado);
            const reciboRevertido = poliza.recibos?.[indiceRecibo];
            if (!Number.isInteger(indiceRecibo) || !reciboRevertido) {
                return res.status(404).json({ error: 'Recibo no encontrado' });
            }
            if (reciboRevertido.liquidadoConAjuste !== true
                && String(reciboRevertido.estadoRecibo || reciboRevertido.estado || '').toLowerCase() !== 'pagado') {
                return res.status(409).json({ error: 'El recibo ya no está pagado' });
            }
            const montoOriginalGuardado = reciboRevertido.montoOriginal
                ?? reciboRevertido.montoOriginalRecibo;
            const montoOriginalValido = montoOriginalGuardado !== null
                && montoOriginalGuardado !== undefined
                && montoOriginalGuardado !== ''
                && Number.isFinite(Number(montoOriginalGuardado))
                && Number(montoOriginalGuardado) >= 0;

            const reciboId = String(reciboRevertido._id);
            const pagosVinculados = (poliza.pagos || []).filter(pago =>
                pago.reciboId && String(pago.reciboId) === reciboId
            );
            let pagosAsociados = pagosVinculados;
            if (pagosAsociados.length === 0) {
                const montoReciboPagado = Number(reciboRevertido.montoPagado)
                    || Number(reciboRevertido.montoRecibo)
                    || 0;
                const pagosSinVinculo = (poliza.pagos || []).filter(pago =>
                    !pago.reciboId
                    && String(pago.estado || '').toLowerCase() === 'pagado'
                    && Math.abs((Number(pago.monto) || 0) - montoReciboPagado) <= 0.01
                );
                const fechaPagoRecibo = Date.parse(reciboRevertido.fechaPago);
                const pagosPorFecha = Number.isNaN(fechaPagoRecibo)
                    ? []
                    : pagosSinVinculo.filter(pago => Date.parse(pago.fechaPago) === fechaPagoRecibo);
                pagosAsociados = pagosPorFecha.length > 0
                    ? pagosPorFecha
                    : pagosSinVinculo.length === 1 ? pagosSinVinculo : [];
            }
            const montoRevertir = pagosAsociados.length
                ? pagosAsociados.reduce((total, pago) => total + (Number(pago.monto) || 0), 0)
                : Number(reciboRevertido.montoPagado) || Number(reciboRevertido.montoRecibo) || 0;
            const referenciasDesligadas = combinarReferenciasComprobante(
                extraerReferenciasDriveComprobante(reciboRevertido),
                ...pagosAsociados.map(extraerReferenciasDriveComprobante)
            );
            referenciasDesligadas.ids.forEach(fileId => driveIdsDesligados.add(fileId));
            const idsPagosAsociados = new Set(pagosAsociados.map(pago => String(pago._id)));
            poliza.pagos = (poliza.pagos || []).filter(pago =>
                (pago.reciboId && String(pago.reciboId) !== reciboId)
                || (!pago.reciboId && !idsPagosAsociados.has(String(pago._id)))
            );
            quitarTodasReferenciasComprobante(reciboRevertido);

            reciboRevertido.estadoRecibo = 'pendiente';
            if (reciboRevertido.liquidadoConAjuste === true && montoOriginalValido) {
                reciboRevertido.montoRecibo = Number(montoOriginalGuardado);
            }
            reciboRevertido.fechaPago = null;
            reciboRevertido.metodoPago = null;
            reciboRevertido.montoPagado = 0;
            reciboRevertido.montoOriginal = null;
            reciboRevertido.ajuste = 0;
            reciboRevertido.montoOriginalRecibo = null;
            reciboRevertido.liquidadoConAjuste = false;
            reciboRevertido.diferenciaAjuste = 0;
            reciboRevertido.notaAjuste = '';
            reciboRevertido.registradoPor = null;
            reciboRevertido.gestorCobranza = null;
            reciboRevertido.comentarioCobranza = null;

            registrarHistorialPagoRevertido(
                poliza,
                reciboRevertido,
                userId,
                `Pago del recibo ${reciboRevertido.numeroRecibo || indiceRecibo + 1} revertido.`
            );
            recalcularSaldoPolizaDespuesDeReversion(poliza);
            if (montoRevertir <= 0) {
                console.warn(`[eliminarPago] Recibo ${reciboId} se revirtió sin pagos asociados.`);
            }
        } else {
            const indicePago = Number(pagoIndex);
            if (!poliza.pagos || !Number.isInteger(indicePago) || indicePago < 0 || indicePago >= poliza.pagos.length) {
                return res.status(404).json({ error: 'Pago no encontrado' });
            }
            const pagoABorrar = poliza.pagos[indicePago];
            const montoRevertir = Number(pagoABorrar?.monto) || 0;
            const referenciasDesligadas = extraerReferenciasDriveComprobante(pagoABorrar);
            referenciasDesligadas.ids.forEach(fileId => driveIdsDesligados.add(fileId));
            const reciboVinculado = pagoABorrar.reciboId
                ? (poliza.recibos || []).find(recibo => String(recibo._id) === String(pagoABorrar.reciboId))
                    || (poliza.endosos || []).find(recibo => String(recibo._id) === String(pagoABorrar.reciboId))
                : null;
            poliza.pagos.splice(indicePago, 1);
            if (reciboVinculado) {
                const pagosRestantes = (poliza.pagos || []).filter(pago =>
                    String(pago.reciboId || '') === String(reciboVinculado._id)
                );
                if (pagosRestantes.length) {
                    desligarReferenciasComprobante(reciboVinculado, referenciasDesligadas);
                    reciboVinculado.montoPagado = pagosRestantes.reduce(
                        (total, pago) => total + (Number(pago.monto) || 0),
                        0
                    );
                    reciboVinculado.estadoRecibo = reciboVinculado.montoPagado
                        >= (Number(reciboVinculado.montoRecibo) || 0) ? 'pagado' : 'pendiente';
                    if (reciboVinculado.estadoRecibo !== 'pagado') reciboVinculado.fechaPago = null;
                } else {
                    const referenciasRecibo = extraerReferenciasDriveComprobante(reciboVinculado);
                    referenciasRecibo.ids.forEach(fileId => driveIdsDesligados.add(fileId));
                    quitarTodasReferenciasComprobante(reciboVinculado);
                    if (reciboVinculado.liquidadoConAjuste === true) {
                        const montoOriginal = Number(
                            reciboVinculado.montoOriginal ?? reciboVinculado.montoOriginalRecibo
                        );
                        if (Number.isFinite(montoOriginal) && montoOriginal >= 0) {
                            reciboVinculado.montoRecibo = montoOriginal;
                        }
                    }
                    reciboVinculado.estadoRecibo = 'pendiente';
                    reciboVinculado.fechaPago = null;
                    reciboVinculado.metodoPago = null;
                    reciboVinculado.montoPagado = 0;
                    reciboVinculado.montoOriginal = null;
                    reciboVinculado.montoOriginalRecibo = null;
                    reciboVinculado.ajuste = 0;
                    reciboVinculado.liquidadoConAjuste = false;
                    reciboVinculado.diferenciaAjuste = 0;
                    reciboVinculado.notaAjuste = '';
                    reciboVinculado.registradoPor = null;
                    reciboVinculado.gestorCobranza = null;
                    reciboVinculado.comentarioCobranza = null;
                }
                registrarHistorialPagoRevertido(
                    poliza,
                    reciboVinculado,
                    userId,
                    `Pago eliminado del recibo ${reciboVinculado.numeroRecibo || ''}.`
                );
                recalcularSaldoPolizaDespuesDeReversion(poliza);
            } else {
                poliza.saldoRestante = (Number(poliza.saldoRestante) || 0) + montoRevertir;
                if (poliza.proximoPago) {
                    const proximoPago = new Date(poliza.proximoPago);
                    proximoPago.setMonth(proximoPago.getMonth() - 1);
                    poliza.proximoPago = proximoPago;
                }
                const vencimientoPoliza = poliza.fechas?.vencimiento
                    ? new Date(poliza.fechas.vencimiento)
                    : null;
                poliza.estado = poliza.yaRenovada === true
                    ? (poliza.estado === 'Cancelada'
                        ? 'Cancelada'
                        : vencimientoPoliza && vencimientoPoliza > new Date() ? 'Activa' : 'Renovada')
                    : 'PendienteRenovacion';
                poliza.estadoPago = 'pendiente';
                registrarHistorialPagoRevertido(poliza, null, userId, 'Pago eliminado del historial.');
            }
        }
        await poliza.save();
        const drive = await procesarPapeleraComprobantesDrive(poliza, driveIdsDesligados);
        res.json({
            success: true,
            message: 'Pago eliminado correctamente',
            poliza,
            driveStatus: drive.driveStatus,
            driveDetails: drive.driveDetails
        });
    } catch (error) {
        console.error('[eliminarPago] Error:', error);
        res.status(500).json({ error: 'Error al eliminar pago', details: error.message });
    }
};

// ENDPOINT: Actualizar fecha de próximo pago
const actualizarProximoPago = async (req, res) => {
    try {
        const { id } = req.params;
        const { proximoPago } = req.body;
        const empresaId = req.user.empresaId;
        
        const poliza = await Poliza.findOne({ _id: id, empresaId, deletedAt: null });
        
        if (!poliza) {
            return res.status(404).json({ error: 'Póliza no encontrada' });
        }
        
        poliza.proximoPago = new Date(proximoPago);
        await poliza.save();
        
        res.json({ success: true, message: 'Próximo pago actualizado correctamente', poliza });
    } catch (error) {
        console.error('[actualizarProximoPago] Error:', error);
        res.status(500).json({ error: 'Error al actualizar próximo pago', details: error.message });
    }
};

// ENDPOINT: Enviar recordatorio por correo
const enviarRecordatorioCorreo = async (req, res) => {
    try {
        const { polizaId, destinatario, asunto, mensaje } = req.body;
        const empresaId = req.user.empresaId;
        
        const poliza = await Poliza.findOne({ _id: polizaId, empresaId, deletedAt: null });
        
        if (!poliza) {
            return res.status(404).json({ error: 'Póliza no encontrada' });
        }
        if (bloquearRecordatorioCargoAutomatico(res, poliza)) return;
        
        // Calcular destinatario automáticamente si está vacío (para Cobranza Diaria)
        let destinatarioFinal = destinatario;
        if (!destinatario || destinatario.trim() === '') {
            
            // PRIORIDAD: Usar correo del modelo Cliente si existe clienteId
            if (poliza.clienteId) {
                const Cliente = require('../models/Cliente');
                const cliente = await Cliente.findById(poliza.clienteId).lean();
                if (cliente && cliente.email) {
                    destinatarioFinal = cliente.email;
                }
            }
            
            // Fallback a campos legacy de póliza
            if (!destinatarioFinal) {
                destinatarioFinal = poliza.clienteEmail || '';
            }
            
            // Fallback final a email de prueba
            if (!destinatarioFinal) {
                destinatarioFinal = 'correoprueba@ejemplo.com';
            }
        }
        
        
        // Calcular monto a pagar según la lógica existente
        let montoPago = 0;
        if (poliza.primerPago && poliza.primerPago > 0) {
            montoPago = poliza.primerPago;
        } else if (poliza.montoAbono && poliza.montoAbono > 0) {
            montoPago = poliza.montoAbono;
        } else {
            const primaTotal = poliza.primaTotal || 0;
            switch (poliza.tipoPago) {
                case 'mensual':
                    montoPago = primaTotal / 12;
                    break;
                case 'trimestral':
                    montoPago = primaTotal / 4;
                    break;
                case 'semestral':
                    montoPago = primaTotal / 2;
                    break;
                case 'anual':
                default:
                    montoPago = primaTotal;
                    break;
            }
        }
        
        // Formatear monto
        const montoFormateado = formatearMontoPoliza(montoPago, poliza.moneda);
        
        const htmlPlantilla = construirCorreoCobranza({
            cliente: poliza.cliente,
            mensaje: 'Esperamos que se encuentre muy bien. Le recordamos amablemente que su póliza requiere atención. Si ya realizó el pago, puede hacer caso omiso a este mensaje.',
            numeroPoliza: poliza.numeroPoliza,
            aseguradora: poliza.aseguradora,
            monto: montoFormateado,
            enlacePago: poliza.enlacePago
        });

        const { enviarEmail } = require('../services/notificationService');
        const Notificacion = require('../models/Notificacion');
        
        await enviarEmail({ 
            empresaId, 
            destinatario: destinatarioFinal, 
            asunto: asunto || 'Recordatorio de Póliza',
            cuerpo: htmlPlantilla 
        });
        
        // Guardar en historial de notificaciones de la póliza
        const diasRestantes = poliza.fechas?.vencimiento 
            ? Math.ceil((new Date(poliza.fechas.vencimiento) - new Date()) / (1000 * 60 * 60 * 24))
            : 0;
        
        poliza.historialNotificaciones.push({
            fecha: new Date(),
            tipo: 'recordatorio_manual',
            canal: 'email',
            mensaje: htmlPlantilla,
            estado: 'enviada',
            diasRestantes: diasRestantes,
            enviadoManualmente: true
        });
        
        // Limitar historial a 50 registros más recientes
        if (poliza.historialNotificaciones.length > 50) {
            poliza.historialNotificaciones = poliza.historialNotificaciones.slice(-50);
        }
        
        await poliza.save();
        
        // Guardar log de notificación en modelo Notificación
        const logNotificacion = new Notificacion({ 
            empresaId, 
            polizaId: poliza._id, 
            tipo: 'recordatorio_pago', 
            canal: 'email', 
            destinatario: destinatarioFinal, 
            mensaje: htmlPlantilla 
        });
        logNotificacion.estado = 'enviada';
        logNotificacion.fechaEnvio = new Date();
        await logNotificacion.save();
        
        res.json({ success: true, message: 'Recordatorio enviado correctamente' });
    } catch (error) {
        console.error('[enviarRecordatorioCorreo] Error:', error);
        res.status(500).json({ error: 'Error al enviar recordatorio', details: error.message });
    }
};

// ENDPOINT: Cobranza Diaria - Pólizas que requieren gestión hoy
const COBRANZA_TZ = 'America/Monterrey';

const obtenerCobranzaDiaria = async (req, res) => {
    try {
        const empresaId = req.user.empresaId;
        const userRole = req.user.role;
        const userId = req.user._id || req.user.id;
        const page = req.query.page === undefined ? 1 : Number(req.query.page);
        const limit = req.query.limit === undefined ? 20 : Number(req.query.limit);
        const search = String(req.query.search || '').trim();
        const aseguradora = String(req.query.aseguradora || '').trim();
        const asesorId = String(req.query.asesorId || '').trim();
        const filtroDias = String(req.query.filtroDias || 'todos').trim();
        const filtroEstadoPoliza = String(req.query.estadoPoliza || 'vigentes').trim();
        if (!Number.isSafeInteger(page) || page < 1
            || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
            return res.status(400).json({ success: false, error: 'La página debe ser positiva y el límite debe estar entre 1 y 100.' });
        }
        if (search.length > 100 || aseguradora.length > 120) {
            return res.status(400).json({ success: false, error: 'Uno de los filtros excede la longitud permitida.' });
        }
        if (!['todos', 'urgentes', 'atencion', 'gracia'].includes(filtroDias)) {
            return res.status(400).json({ success: false, error: 'El filtro de días seleccionado no es válido.' });
        }
        if (!['vigentes', 'canceladas', 'todas'].includes(filtroEstadoPoliza)) {
            return res.status(400).json({ success: false, error: 'El filtro de estado seleccionado no es válido.' });
        }
        if (userRole === 'admin' && asesorId && !mongoose.Types.ObjectId.isValid(asesorId)) {
            return res.status(400).json({ success: false, error: 'El asesor seleccionado no es válido.' });
        }
        const skipCount = (page - 1) * limit;

        const hoyMX = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Monterrey' });
        const hoyString = hoyMX;
        const hoyInicio = { $dateFromString: { dateString: hoyString, timezone: COBRANZA_TZ } };
        const [anioMX, mesMX, diaMX] = hoyMX.split('-').map(Number);
        const medianocheMXComoUTC = Date.UTC(anioMX, mesMX - 1, diaMX);
        const formatoFechaZonaMX = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'America/Monterrey',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hourCycle: 'h23'
        });
        let inicioDiaMXTimestamp = medianocheMXComoUTC;
        for (let intento = 0; intento < 3; intento += 1) {
            const partesFecha = {};
            formatoFechaZonaMX.formatToParts(new Date(inicioDiaMXTimestamp)).forEach(parte => {
                partesFecha[parte.type] = parte.value;
            });
            const fechaLocalComoUTC = Date.UTC(
                Number(partesFecha.year),
                Number(partesFecha.month) - 1,
                Number(partesFecha.day),
                Number(partesFecha.hour),
                Number(partesFecha.minute),
                Number(partesFecha.second)
            );
            const desfaseZona = fechaLocalComoUTC - inicioDiaMXTimestamp;
            const nuevoInicioDia = medianocheMXComoUTC - desfaseZona;
            if (nuevoInicioDia === inicioDiaMXTimestamp) break;
            inicioDiaMXTimestamp = nuevoInicioDia;
        }
        const inicioDiaMX = new Date(inicioDiaMXTimestamp);
        const estadoPendienteRenovacionRegex =
            /^(?:pendiente(?:[\s_-]*de)?[\s_-]*renovaci[oó]n|en[\s_-]*renovaci[oó]n|renovaci[oó]n)$/i;
        const estadosReciboCobranza = filtroEstadoPoliza === 'vigentes'
            ? ['pendiente']
            : ['pendiente', 'cancelado'];
        const estadosPolizaSinRecibos = filtroEstadoPoliza === 'canceladas'
            ? [/^cancelada$/i]
            : [
                /^activa/i,
                /^pendiente.*renovaci[oó]n/i,
                /^pendienterenovacion/i,
                /^renovaci[oó]n/i,
                ...(filtroEstadoPoliza === 'todas' ? [/^cancelada$/i, /^vencida$/i, /^renovada$/i] : [])
            ];

        const matchInicial = {
            empresaId: new mongoose.Types.ObjectId(empresaId),
            $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }]
        };
        if (filtroEstadoPoliza === 'vigentes') {
            matchInicial.estado = { $nin: [/^renovada$/i, /^vencida$/i, /^cancelada$/i] };
        } else if (filtroEstadoPoliza === 'canceladas') {
            matchInicial.estado = /^cancelada$/i;
        }
        if (userRole !== 'admin') {
            matchInicial.asesorId = new mongoose.Types.ObjectId(userId);
        } else if (asesorId) {
            matchInicial.asesorId = new mongoose.Types.ObjectId(asesorId);
        }
        if (aseguradora) matchInicial.aseguradora = aseguradora;
        if (search) {
            const escapedSearch = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const searchRegex = new RegExp(escapedSearch, 'i');
            matchInicial.$and = [
                { $or: matchInicial.$or },
                {
                    $or: [
                        { numeroPoliza: searchRegex },
                        { cliente: searchRegex },
                        { numeroSerie: searchRegex },
                        { descripcionVehiculo: searchRegex }
                    ]
                }
            ];
            delete matchInicial.$or;
        }

        const pipeline = [
            { $match: matchInicial },
            ...(filtroEstadoPoliza === 'vigentes' ? [{
                $match: {
                    $or: [
                        { yaRenovada: { $ne: true } },
                        {
                            $expr: {
                                $gte: [
                                    {
                                        $convert: {
                                            input: '$fechas.vencimiento',
                                            to: 'date',
                                            onError: null,
                                            onNull: null
                                        }
                                    },
                                    hoyInicio
                                ]
                            }
                        }
                    ]
                }
            }] : []),
            {
                $project: {
                    _id: 1,
                    asesorId: 1,
                    numeroPoliza: 1,
                    numeroSerie: 1,
                    descripcionVehiculo: 1,
                    vehiculo: 1,
                    placas: 1,
                    cliente: 1,
                    clienteTelefono: 1,
                    clienteEmail: 1,
                    esCargoAutomatico: 1,
                    tieneDatosTarjeta: {
                        $ne: [{ $ifNull: ['$datosTarjeta', ''] }, '']
                    },
                    tipoSeguro: 1,
                    tipoPago: 1,
                    moneda: 1,
                    montoAbono: 1,
                    primaTotal: 1,
                    totalPoliza: 1,
                    primaNeta: 1,
                    primerPago: 1,
                    montoCalculado: 1,
                    montoPagar: 1,
                    saldoRestante: 1,
                    fechaFinGraciaRecibo: 1,
                    proximoPago: 1,
                    fechas: 1,
                    estado: 1,
                    yaRenovada: 1,
                    estadoPago: 1,
                    tipoGestion: 1,
                    diasGracia: 1,
                    fechaLimiteRenovacion: 1,
                    aseguradora: 1,
                    enlacePago: 1,
                    historialNotificaciones: 1,
                    recibos: 1,
                    endosos: 1,
                    pagos: 1
                }
            },
            {
                $addFields: {
                    esCargoAutomatico: { $eq: [{ $ifNull: ['$esCargoAutomatico', false] }, true] },
                    _cantidadRecibos: { $size: { $ifNull: ['$recibos', []] } },
                    _sumaRecibos: {
                        $reduce: {
                            input: { $ifNull: ['$recibos', []] },
                            initialValue: 0,
                            in: {
                                $let: {
                                    vars: {
                                        monto: { $convert: { input: '$$this.monto', to: 'double', onError: 0, onNull: 0 } },
                                        importe: { $convert: { input: '$$this.importe', to: 'double', onError: 0, onNull: 0 } },
                                        montoRecibo: { $convert: { input: '$$this.montoRecibo', to: 'double', onError: 0, onNull: 0 } }
                                    },
                                    in: {
                                        $add: [
                                            '$$value',
                                            {
                                                $cond: [
                                                    { $ne: ['$$monto', 0] },
                                                    '$$monto',
                                                    {
                                                        $cond: [
                                                            { $ne: ['$$importe', 0] },
                                                            '$$importe',
                                                            '$$montoRecibo'
                                                        ]
                                                    }
                                                ]
                                            }
                                        ]
                                    }
                                }
                            }
                        }
                    },
                    _primaRef: {
                        $switch: {
                            branches: [
                                { case: { $ne: [{ $convert: { input: '$primaTotal', to: 'double', onError: 0, onNull: 0 } }, 0] }, then: { $convert: { input: '$primaTotal', to: 'double', onError: 0, onNull: 0 } } },
                                { case: { $ne: [{ $convert: { input: '$totalPoliza', to: 'double', onError: 0, onNull: 0 } }, 0] }, then: { $convert: { input: '$totalPoliza', to: 'double', onError: 0, onNull: 0 } } },
                                { case: { $ne: [{ $convert: { input: '$primaNeta', to: 'double', onError: 0, onNull: 0 } }, 0] }, then: { $convert: { input: '$primaNeta', to: 'double', onError: 0, onNull: 0 } } },
                                { case: { $ne: [{ $convert: { input: '$primerPago', to: 'double', onError: 0, onNull: 0 } }, 0] }, then: { $convert: { input: '$primerPago', to: 'double', onError: 0, onNull: 0 } } }
                            ],
                            default: 0
                        }
                    },
                    _fechaVencimiento: {
                        $cond: {
                            if: { $ne: [{ $ifNull: ['$fechas.vencimiento', null] }, null] },
                            then: { $toDate: '$fechas.vencimiento' },
                            else: null
                        }
                    },
                    _fechaProximoPago: {
                        $cond: {
                            if: { $ne: [{ $ifNull: ['$proximoPago', null] }, null] },
                            then: { $toDate: '$proximoPago' },
                            else: null
                        }
                    }
                }
            },
            {
                $addFields: {
                    _estaLiquidada: {
                        $and: [
                            { $gt: ['$_cantidadRecibos', 0] },
                            { $gt: ['$_sumaRecibos', 0] },
                            {
                                $allElementsTrue: {
                                    $map: {
                                        input: { $ifNull: ['$recibos', []] },
                                        as: 'recibo',
                                        in: {
                                            $eq: [
                                                {
                                                    $toLower: {
                                                        $cond: [
                                                            { $ne: [{ $ifNull: ['$$recibo.estado', ''] }, ''] },
                                                            '$$recibo.estado',
                                                            { $ifNull: ['$$recibo.estadoRecibo', ''] }
                                                        ]
                                                    }
                                                },
                                                'pagado'
                                            ]
                                        }
                                    }
                                }
                            }
                        ]
                    }
                }
            },
            {
                $addFields: {
                    _enCerosSinRecibos: {
                        $and: [
                            {
                                $or: [
                                    { $eq: ['$_cantidadRecibos', 0] },
                                    { $and: [{ $lte: ['$_sumaRecibos', 0] }, { $lte: ['$_primaRef', 0] }] }
                                ]
                            },
                            { $ne: ['$_estaLiquidada', true] },
                            {
                                $not: [{
                                    $regexMatch: {
                                        input: { $ifNull: ['$estado', ''] },
                                        regex: /^(cancelada|renovada|vencida)$/i
                                    }
                                }]
                            }
                        ]
                    }
                }
            },
            {
                $addFields: {
                    _cobranzaItems: {
                        $concatArrays: [
                            {
                                $map: {
                                    input: {
                                        $filter: {
                                            input: { $ifNull: ['$recibos', []] },
                                            as: 'recibo',
                                            cond: {
                                                $in: [
                                                    { $toLower: { $ifNull: ['$$recibo.estadoRecibo', ''] } },
                                                    estadosReciboCobranza
                                                ]
                                            }
                                        }
                                    },
                                    as: 'recibo',
                                    in: {
                                        $mergeObjects: [
                                            '$$recibo',
                                            {
                                                _tipoCobranza: {
                                                    $cond: [
                                                        {
                                                            $regexMatch: {
                                                                input: { $ifNull: ['$$recibo.numeroRecibo', ''] },
                                                                regex: /^END(?:-|$)/i
                                                            }
                                                        },
                                                        'endosoLegacy',
                                                        'recibo'
                                                    ]
                                                },
                                                _indiceCobranza: {
                                                    $indexOfArray: [
                                                        {
                                                            $map: {
                                                                input: { $ifNull: ['$recibos', []] },
                                                                as: 'item',
                                                                in: '$$item._id'
                                                            }
                                                        },
                                                        '$$recibo._id'
                                                    ]
                                                }
                                            }
                                        ]
                                    }
                                }
                            },
                            {
                                $map: {
                                    input: {
                                        $filter: {
                                            input: { $ifNull: ['$endosos', []] },
                                            as: 'endoso',
                                            cond: {
                                                $in: [
                                                    { $toLower: { $ifNull: ['$$endoso.estadoRecibo', ''] } },
                                                    estadosReciboCobranza
                                                ]
                                            }
                                        }
                                    },
                                    as: 'endoso',
                                    in: {
                                        $mergeObjects: [
                                            '$$endoso',
                                            {
                                                _tipoCobranza: 'endoso',
                                                _indiceCobranza: {
                                                    $indexOfArray: [
                                                        {
                                                            $map: {
                                                                input: { $ifNull: ['$endosos', []] },
                                                                as: 'item',
                                                                in: '$$item._id'
                                                            }
                                                        },
                                                        '$$endoso._id'
                                                    ]
                                                }
                                            }
                                        ]
                                    }
                                }
                            }
                        ]
                    }
                }
            },
            {
                $addFields: {
                    _cobranzaItems: {
                        $cond: [
                            {
                                $and: [
                                    '$_enCerosSinRecibos',
                                    { $eq: [{ $size: { $ifNull: ['$_cobranzaItems', []] } }, 0] }
                                ]
                            },
                            [{
                                _tipoCobranza: 'sinRecibos',
                                _indiceCobranza: -1,
                                numeroRecibo: '',
                                montoRecibo: 0,
                                estadoRecibo: 'pendiente'
                            }],
                            '$_cobranzaItems'
                        ]
                    }
                }
            },
            { $unwind: { path: '$_cobranzaItems', preserveNullAndEmptyArrays: true } },
            {
                $match: {
                    $or: [
                        {
                            $expr: {
                                $ne: [
                                    { $ifNull: ['$_cobranzaItems', null] },
                                    null
                                ]
                            }
                        },
                        {
                            recibos: null,
                            estado: { $in: estadosPolizaSinRecibos }
                        },
                        { _enCerosSinRecibos: true }
                    ]
                }
            },
            {
                $addFields: {
                    _reciboPendiente: { $ifNull: ['$_cobranzaItems', null] },
                    reciboPendienteTipo: '$_cobranzaItems._tipoCobranza',
                    reciboPendienteIndex: '$_cobranzaItems._indiceCobranza'
                }
            },
            {
                $addFields: {
                    _fechaVencimientoReciboPendiente: {
                        $convert: {
                            input: {
                                $ifNull: [
                                    '$_reciboPendiente.fechaVencimientoRecibo',
                                    { $ifNull: ['$_reciboPendiente.fechaVencimiento', '$proximoPago'] }
                                ]
                            },
                            to: 'date',
                            onError: null,
                            onNull: null
                        }
                    },
                    _fechaFinGraciaPersistida: {
                        $convert: {
                            input: '$_reciboPendiente.fechaFinGraciaRecibo',
                            to: 'date',
                            onError: null,
                            onNull: null
                        }
                    }
                }
            },
            {
                $addFields: {
                    _fechaFinGraciaRecibo: {
                        $cond: [
                            { $in: ['$_reciboPendiente._tipoCobranza', ['endoso', 'endosoLegacy']] },
                            {
                                $ifNull: [
                                    {
                                        $convert: {
                                            input: '$_reciboPendiente.fechaVencimientoRecibo',
                                            to: 'date',
                                            onError: null,
                                            onNull: null
                                        }
                                    },
                                    '$_fechaVencimientoReciboPendiente'
                                ]
                            },
                            {
                                $ifNull: [
                                    '$_fechaFinGraciaPersistida',
                                    {
                                        $cond: [
                                            { $ne: ['$_fechaVencimientoReciboPendiente', null] },
                                            { $add: ['$_fechaVencimientoReciboPendiente', DIAS_GRACIA_RECIBO_MS] },
                                            null
                                        ]
                                    }
                                ]
                            }
                        ]
                    }
                }
            },
            {
                $addFields: {
                    fechaFinGraciaRecibo: {
                        $convert: {
                            input: '$_fechaFinGraciaRecibo',
                            to: 'date',
                            onError: null,
                            onNull: null
                        }
                    }
                }
            },
            {
                $addFields: {
                    _fechaProximoPago: { $ifNull: ['$_fechaFinGraciaRecibo', '$_fechaProximoPago'] }
                }
            },
            {
                $addFields: {
                    diasRestantesVencimiento: {
                        $cond: {
                            if: { $ne: ['$_fechaVencimiento', null] },
                            then: {
                                $dateDiff: {
                                    startDate: hoyInicio,
                                    endDate: '$_fechaVencimiento',
                                    unit: 'day',
                                    timezone: COBRANZA_TZ
                                }
                            },
                            else: null
                        }
                    },
                    diasRestantesPago: {
                        $cond: {
                            if: { $ne: [{ $ifNull: ['$fechaFinGraciaRecibo', '$_fechaProximoPago'] }, null] },
                            then: {
                                $dateDiff: {
                                    startDate: hoyInicio,
                                    endDate: { $ifNull: ['$fechaFinGraciaRecibo', '$_fechaProximoPago'] },
                                    unit: 'day',
                                    timezone: COBRANZA_TZ
                                }
                            },
                            else: null
                        }
                    },
                    diasRestantesGracia: {
                        $cond: {
                            if: { $ne: ['$_fechaFinGraciaRecibo', null] },
                            then: {
                                $dateDiff: {
                                    startDate: hoyInicio,
                                    endDate: '$_fechaFinGraciaRecibo',
                                    unit: 'day',
                                    timezone: COBRANZA_TZ
                                }
                            },
                            else: null
                        }
                    }
                }
            },
            {
                $addFields: {
                    diasRestantes: {
                        $convert: {
                            input: {
                                $cond: [
                                    { $ne: ['$_reciboPendiente', null] },
                                    {
                                        $cond: [
                                            { $ne: ['$fechaFinGraciaRecibo', null] },
                                            {
                                                $dateDiff: {
                                                    startDate: hoyInicio,
                                                    endDate: '$fechaFinGraciaRecibo',
                                                    unit: 'day',
                                                    timezone: COBRANZA_TZ
                                                }
                                            },
                                            null
                                        ]
                                    },
                                    {
                                        $switch: {
                                            branches: [
                                                {
                                                    case: {
                                                        $and: [
                                                            { $ne: ['$diasRestantesVencimiento', null] },
                                                            { $ne: ['$diasRestantesPago', null] }
                                                        ]
                                                    },
                                                    then: { $min: ['$diasRestantesVencimiento', '$diasRestantesPago'] }
                                                },
                                                {
                                                    case: { $ne: ['$diasRestantesVencimiento', null] },
                                                    then: '$diasRestantesVencimiento'
                                                },
                                                {
                                                    case: { $ne: ['$diasRestantesPago', null] },
                                                    then: '$diasRestantesPago'
                                                }
                                            ],
                                            default: null
                                        }
                                    }
                                ]
                            },
                            to: 'int',
                            onError: null,
                            onNull: null
                        }
                    },
                    tipoGestion: {
                        $cond: {
                            if: { $ne: ['$_reciboPendiente', null] },
                            then: 'pago_pendiente',
                            else: {
                                $cond: [
                                    {
                                        $and: [
                                            { $ne: [{ $ifNull: ['$yaRenovada', false] }, true] },
                                            { $ne: ['$diasRestantesVencimiento', null] },
                                            {
                                                $or: [
                                                    { $eq: ['$diasRestantesPago', null] },
                                                    { $lte: ['$diasRestantesVencimiento', '$diasRestantesPago'] }
                                                ]
                                            }
                                        ]
                                    },
                                    'vencimiento_poliza',
                                    'pago_pendiente'
                                ]
                            }
                        }
                    },
                    montoCalculado: {
                        $cond: {
                            if: {
                                $gt: [
                                    { $size: { $ifNull: ['$pagos', []] } },
                                    0
                                ]
                            },
                            then: {
                                $cond: {
                                    if: { $and: [{ $gt: ['$montoAbono', 0] }, { $ne: ['$montoAbono', null] }] },
                                    then: '$montoAbono',
                                    else: '$primaTotal'
                                }
                            },
                            else: {
                                $cond: {
                                    if: { $and: [{ $gt: ['$primerPago', 0] }, { $ne: ['$primerPago', null] }] },
                                    then: '$primerPago',
                                    else: {
                                        $cond: {
                                            if: { $and: [{ $gt: ['$montoAbono', 0] }, { $ne: ['$montoAbono', null] }] },
                                            then: '$montoAbono',
                                            else: {
                                                $cond: {
                                                    if: { $eq: ['$tipoPago', 'mensual'] },
                                                    then: { $divide: ['$primaTotal', 12] },
                                                    else: {
                                                        $cond: {
                                                            if: { $eq: ['$tipoPago', 'trimestral'] },
                                                            then: { $divide: ['$primaTotal', 4] },
                                                            else: '$primaTotal'
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            },
            {
                $match: {
                    $or: [
                        { diasRestantes: { $ne: null } },
                        { estado: { $regex: estadoPendienteRenovacionRegex } },
                        { _enCerosSinRecibos: true }
                    ]
                }
            },
            {
                $facet: {
                    registros: [
                        {
                            $match: {
                                $or: [
                                    {
                                        diasRestantes: {
                                            ...(filtroDias === 'urgentes' ? { $lte: 7 } : {}),
                                            ...(filtroDias === 'atencion' ? { $gte: 8, $lte: 15 } : {}),
                                            ...(filtroDias === 'gracia' ? { $gte: 16, $lte: 45 } : {}),
                                            ...(filtroDias === 'todos' ? { $ne: null } : {})
                                        }
                                    },
                                    { estado: { $regex: estadoPendienteRenovacionRegex } },
                                    { _enCerosSinRecibos: true }
                                ]
                            }
                        },
                        { $sort: { diasRestantes: 1, fechaFinGraciaRecibo: 1, _id: 1, reciboPendienteIndex: 1, reciboPendienteTipo: 1 } },
                        { $skip: skipCount },
                        { $limit: limit },
                        {
                            $project: {
                                _id: 1,
                                asesorId: 1,
                                numeroPoliza: 1,
                                numeroSerie: 1,
                                descripcionVehiculo: 1,
                                vehiculo: 1,
                                placas: 1,
                                cliente: 1,
                                clienteTelefono: 1,
                                clienteEmail: 1,
                                esCargoAutomatico: 1,
                                tieneDatosTarjeta: 1,
                                tipoSeguro: 1,
                                tipoPago: 1,
                                moneda: 1,
                                primaTotal: 1,
                                primerPago: 1,
                                montoAbono: 1,
                                emisionEnPrimerPago: 1,
                                primaNeta: 1,
                                recargoPagoFraccionado: 1,
                                gastosExpedicion: 1,
                                otrosServiciosContratados: 1,
                                duracionMeses: 1,
                                fechas: 1,
                                enCerosSinRecibos: '$_enCerosSinRecibos',
                                montoCalculado: 1,
                                reciboPendiente: {
                                    $cond: [
                                        { $ne: ['$_reciboPendiente', null] },
                                        {
                                            $mergeObjects: [
                                                '$_reciboPendiente',
                                                { fechaFinGraciaRecibo: '$_fechaFinGraciaRecibo' }
                                            ]
                                        },
                                        null
                                    ]
                                },
                                reciboPendienteIndex: 1,
                                reciboPendienteTipo: 1,
                                fechaFinGraciaRecibo: '$_fechaFinGraciaRecibo',
                                diasRestantesGracia: 1,
                                vencimiento: '$_fechaVencimiento',
                                proximoPago: '$_fechaProximoPago',
                                estado: 1,
                                yaRenovada: 1,
                                estadoPago: 1,
                                tipoGestion: 1,
                                diasRestantes: 1,
                                aseguradora: 1,
                                enlacePago: 1,
                                historialNotificaciones: 1
                            }
                        }
                    ],
                    registrosCount: [
                        {
                            $match: {
                                $or: [
                                    {
                                        diasRestantes: {
                                            ...(filtroDias === 'urgentes' ? { $lte: 7 } : {}),
                                            ...(filtroDias === 'atencion' ? { $gte: 8, $lte: 15 } : {}),
                                            ...(filtroDias === 'gracia' ? { $gte: 16, $lte: 45 } : {}),
                                            ...(filtroDias === 'todos' ? { $ne: null } : {})
                                        }
                                    },
                                    { estado: { $regex: estadoPendienteRenovacionRegex } },
                                    { _enCerosSinRecibos: true }
                                ]
                            }
                        },
                        { $count: 'total' }
                    ],
                    vencidas: [
                        { $match: { diasRestantes: { $lt: 0 } } },
                        { $sort: { diasRestantes: 1, _fechaVencimientoReciboPendiente: 1, reciboPendienteIndex: 1 } },
                        { $skip: skipCount },
                        { $limit: limit },
                        {
                            $project: {
                                _id: 1,
                                asesorId: 1,
                                numeroPoliza: 1,
                                cliente: 1,
                                clienteTelefono: 1,
                                clienteEmail: 1,
                                esCargoAutomatico: 1,
                                tieneDatosTarjeta: 1,
                                tipoSeguro: 1,
                                tipoPago: 1,
                                moneda: 1,
                                primaTotal: 1,
                                primerPago: 1,
                                montoAbono: 1,
                                emisionEnPrimerPago: 1,
                                primaNeta: 1,
                                recargoPagoFraccionado: 1,
                                gastosExpedicion: 1,
                                otrosServiciosContratados: 1,
                                duracionMeses: 1,
                                fechas: 1,
                                enCerosSinRecibos: '$_enCerosSinRecibos',
                                montoCalculado: 1,
                                reciboPendiente: {
                                    $cond: [
                                        { $ne: ['$_reciboPendiente', null] },
                                        {
                                            $mergeObjects: [
                                                '$_reciboPendiente',
                                                { fechaFinGraciaRecibo: '$_fechaFinGraciaRecibo' }
                                            ]
                                        },
                                        null
                                    ]
                                },
                                reciboPendienteIndex: 1,
                                reciboPendienteTipo: 1,
                                fechaFinGraciaRecibo: '$_fechaFinGraciaRecibo',
                                diasRestantesGracia: 1,
                                vencimiento: '$_fechaVencimiento',
                                proximoPago: '$_fechaProximoPago',
                                estado: 1,
                                yaRenovada: 1,
                                estadoPago: 1,
                                tipoGestion: 1,
                                diasRestantes: 1,
                                aseguradora: 1,
                                enlacePago: 1,
                                historialNotificaciones: 1
                            }
                        }
                    ],
                    cobrosHoy: [
                        { $match: { diasRestantes: 0 } },
                        { $sort: { diasRestantes: 1, _fechaVencimientoReciboPendiente: 1, reciboPendienteIndex: 1 } },
                        { $skip: skipCount },
                        { $limit: limit },
                        {
                            $project: {
                                _id: 1,
                                asesorId: 1,
                                numeroPoliza: 1,
                                cliente: 1,
                                clienteTelefono: 1,
                                clienteEmail: 1,
                                esCargoAutomatico: 1,
                                tieneDatosTarjeta: 1,
                                tipoSeguro: 1,
                                tipoPago: 1,
                                moneda: 1,
                                primaTotal: 1,
                                primerPago: 1,
                                montoAbono: 1,
                                emisionEnPrimerPago: 1,
                                primaNeta: 1,
                                recargoPagoFraccionado: 1,
                                gastosExpedicion: 1,
                                otrosServiciosContratados: 1,
                                duracionMeses: 1,
                                montoCalculado: 1,
                                reciboPendiente: {
                                    $cond: [
                                        { $ne: ['$_reciboPendiente', null] },
                                        {
                                            $mergeObjects: [
                                                '$_reciboPendiente',
                                                { fechaFinGraciaRecibo: '$_fechaFinGraciaRecibo' }
                                            ]
                                        },
                                        null
                                    ]
                                },
                                reciboPendienteIndex: 1,
                                reciboPendienteTipo: 1,
                                fechaFinGraciaRecibo: '$_fechaFinGraciaRecibo',
                                diasRestantesGracia: 1,
                                vencimiento: '$_fechaVencimiento',
                                proximoPago: '$_fechaProximoPago',
                                estado: 1,
                                yaRenovada: 1,
                                estadoPago: 1,
                                tipoGestion: 1,
                                diasRestantes: 1,
                                aseguradora: 1,
                                enlacePago: 1,
                                historialNotificaciones: 1
                            }
                        }
                    ],
                    porVencer: [
                        { $match: { diasRestantes: { $gt: 0, $lte: 45 } } },
                        { $sort: { diasRestantes: 1, _fechaVencimientoReciboPendiente: 1, reciboPendienteIndex: 1 } },
                        { $skip: skipCount },
                        { $limit: limit },
                        {
                            $project: {
                                _id: 1,
                                asesorId: 1,
                                numeroPoliza: 1,
                                cliente: 1,
                                clienteTelefono: 1,
                                clienteEmail: 1,
                                esCargoAutomatico: 1,
                                tieneDatosTarjeta: 1,
                                tipoSeguro: 1,
                                tipoPago: 1,
                                moneda: 1,
                                primaTotal: 1,
                                primerPago: 1,
                                montoAbono: 1,
                                emisionEnPrimerPago: 1,
                                primaNeta: 1,
                                recargoPagoFraccionado: 1,
                                gastosExpedicion: 1,
                                otrosServiciosContratados: 1,
                                duracionMeses: 1,
                                montoCalculado: 1,
                                reciboPendiente: {
                                    $cond: [
                                        { $ne: ['$_reciboPendiente', null] },
                                        {
                                            $mergeObjects: [
                                                '$_reciboPendiente',
                                                { fechaFinGraciaRecibo: '$_fechaFinGraciaRecibo' }
                                            ]
                                        },
                                        null
                                    ]
                                },
                                reciboPendienteIndex: 1,
                                reciboPendienteTipo: 1,
                                fechaFinGraciaRecibo: '$_fechaFinGraciaRecibo',
                                diasRestantesGracia: 1,
                                vencimiento: '$_fechaVencimiento',
                                proximoPago: '$_fechaProximoPago',
                                estado: 1,
                                yaRenovada: 1,
                                estadoPago: 1,
                                tipoGestion: 1,
                                diasRestantes: 1,
                                aseguradora: 1,
                                enlacePago: 1,
                                historialNotificaciones: 1
                            }
                        }
                    ],
                    vencidasCount: [
                        { $match: { diasRestantes: { $lt: 0 } } },
                        { $count: 'total' }
                    ],
                    cobrosHoyCount: [
                        { $match: { diasRestantes: 0 } },
                        { $count: 'total' }
                    ],
                    porVencerCount: [
                        { $match: { diasRestantes: { $gt: 0, $lte: 45 } } },
                        { $count: 'total' }
                    ]
                }
            }
        ];

        const filtroAseguradoras = {
            empresaId: new mongoose.Types.ObjectId(empresaId),
            $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }]
        };
        if (filtroEstadoPoliza === 'vigentes') {
            filtroAseguradoras.estado = { $nin: [/^Cancelada$/i, /^Renovada$/i, /^Vencida$/i] };
        } else if (filtroEstadoPoliza === 'canceladas') {
            filtroAseguradoras.estado = /^Cancelada$/i;
        }
        if (userRole !== 'admin') {
            filtroAseguradoras.asesorId = new mongoose.Types.ObjectId(userId);
        }
        const [resultado, aseguradoras] = await Promise.all([
            Poliza.aggregate(pipeline),
            Poliza.distinct('aseguradora', filtroAseguradoras)
        ]);
        console.log('[obtenerCobranzaDiaria] Raw facet counts:', {
            vencidas: resultado[0]?.vencidas?.length ?? 0,
            cobrosHoy: resultado[0]?.cobrosHoy?.length ?? 0,
            porVencer: resultado[0]?.porVencer?.length ?? 0
        });
        const datos = resultado[0] || { vencidas: [], cobrosHoy: [], porVencer: [] };

        const filasCobranza = [
            ...(datos.registros || []),
            ...(datos.vencidas || []),
            ...(datos.cobrosHoy || []),
            ...(datos.porVencer || [])
        ];
        const normalizarTelefonoCobranza = telefono => {
            const digitos = String(telefono || '').replace(/\D/g, '');
            if (/^521\d{10}$/.test(digitos)) return digitos.slice(3);
            if (/^52\d{10}$/.test(digitos)) return digitos.slice(2);
            return /^\d{10}$/.test(digitos) ? digitos : '';
        };
        const telefonosCobranza = Array.from(new Set(
            filasCobranza.map(poliza => normalizarTelefonoCobranza(poliza.clienteTelefono)).filter(Boolean)
        ));
        const mensajesPorTelefono = new Map();
        if (telefonosCobranza.length) {
            const variantesTelefono = Array.from(new Set(telefonosCobranza.flatMap(telefono => [
                telefono,
                `52${telefono}`,
                `521${telefono}`
            ])));
            const WhatsappMensaje = require('../models/WhatsappMensaje');
            const mensajesSalientesHoy = await WhatsappMensaje.aggregate([
                {
                    $match: {
                        telefono: { $in: variantesTelefono },
                        direccion: 'saliente',
                        fecha: { $gte: inicioDiaMX }
                    }
                },
                { $group: { _id: '$telefono', fecha: { $max: '$fecha' } } }
            ]);
            mensajesSalientesHoy.forEach(mensaje => {
                const telefono = normalizarTelefonoCobranza(mensaje._id);
                const fecha = new Date(mensaje.fecha);
                if (!telefono || Number.isNaN(fecha.getTime())) return;
                const actual = mensajesPorTelefono.get(telefono);
                if (!actual || fecha > actual) mensajesPorTelefono.set(telefono, fecha);
            });
        }

        const fechaEsHoyMX = fechaValor => {
            const fecha = new Date(fechaValor);
            return !Number.isNaN(fecha.getTime())
                && fecha.toLocaleDateString('en-CA', { timeZone: 'America/Monterrey' }) === hoyMX;
        };
        const obtenerFechaUltimoRecordatorioHoy = poliza => {
            const eventos = [
                ...(Array.isArray(poliza.historialNotificaciones) ? poliza.historialNotificaciones : []),
                ...(Array.isArray(poliza.historialComentarios) ? poliza.historialComentarios : []),
                ...(Array.isArray(poliza.reciboPendiente?.historialComentarios)
                    ? poliza.reciboPendiente.historialComentarios
                    : []),
                ...(Array.isArray(poliza.reciboPendiente?.gestiones) ? poliza.reciboPendiente.gestiones : [])
            ];
            let fechaUltimo = null;
            eventos.forEach(evento => {
                const texto = [
                    evento.texto,
                    evento.mensaje,
                    evento.canal,
                    evento.tipo
                ].filter(Boolean).join(' ');
                if (!/whats\s*app/i.test(texto) || !/recordatorio|recordar|recordamos|recordarte/i.test(texto)) return;
                if (evento.estado && evento.estado !== 'enviada') return;
                const fecha = new Date(evento.fecha || evento.createdAt);
                if (!fechaEsHoyMX(fecha)) return;
                if (!fechaUltimo || fecha > fechaUltimo) fechaUltimo = fecha;
            });
            return fechaUltimo;
        };

        const calcularMontoCalculadoPorRecibo = poliza => {
            const recibo = poliza.reciboPendiente;
            const montoEsperadoRecibo = Number(recibo?.montoEsperado);
            if (Number.isFinite(montoEsperadoRecibo) && montoEsperadoRecibo > 0) {
                return montoEsperadoRecibo;
            }
            const montoCalculadoExistente = Number(poliza.montoCalculado);
            const montoCalculadoFallback = Number.isFinite(montoCalculadoExistente)
                && montoCalculadoExistente > 0
                ? montoCalculadoExistente
                : 0;
            if (!recibo) return montoCalculadoFallback;

            const numeroRecibo = String(recibo?.numeroRecibo || '').match(/REC(?:IBO)?[-\s#]*(\d+)/i);
            const numeroPeriodo = String(recibo?.periodoCobertura || '').match(/^\s*(\d+)\s*\//);
            const indiceIdentificado = [numeroRecibo?.[1], numeroPeriodo?.[1]]
                .map(numero => Number(numero) - 1)
                .find(indice => Number.isInteger(indice) && indice >= 0);
            const indiceRecibo = indiceIdentificado
                ?? (Number.isInteger(Number(poliza.reciboPendienteIndex))
                    ? Number(poliza.reciboPendienteIndex)
                    : -1);
            const cantidadPagos = Math.max(
                1,
                Number(poliza.numeroPagos) || obtenerNumeroRecibosPorTipo(
                    poliza.tipoPago,
                    Number(poliza.duracionMeses) || 12
                )
            );
            if (indiceRecibo < 0 || indiceRecibo >= cantidadPagos) return montoCalculadoFallback;

            const primaTotal = Number(poliza.primaTotal) || 0;
            if (poliza.emisionEnPrimerPago === false) {
                if (primaTotal <= 0) return montoCalculadoFallback;
                const cuota = financialCalculator.roundMoney(primaTotal / cantidadPagos);
                const primerRecibo = financialCalculator.roundMoney(
                    primaTotal - cuota * (cantidadPagos - 1)
                );
                return indiceRecibo === 0 ? primerRecibo : cuota;
            }

            const montoConfigurado = Number(
                indiceRecibo === 0 ? poliza.primerPago : poliza.montoAbono
            );
            if (Number.isFinite(montoConfigurado) && montoConfigurado > 0) return montoConfigurado;

            const basePrima = (Number(poliza.primaNeta) || 0)
                + (Number(poliza.otrosServiciosContratados) || 0)
                + (Number(poliza.recargoPagoFraccionado) || 0);
            const subtotalPorRecibo = basePrima / cantidadPagos;
            const subsecuente = financialCalculator.roundMoney(subtotalPorRecibo * 1.16);
            let primerRecibo = financialCalculator.roundMoney(
                (subtotalPorRecibo + (Number(poliza.gastosExpedicion) || 0)) * 1.16
            );
            const sumaCalculada = primerRecibo + (subsecuente * (cantidadPagos - 1));
            primerRecibo = financialCalculator.roundMoney(
                primerRecibo + primaTotal - sumaCalculada
            );
            const montoCalculado = indiceRecibo === 0 ? primerRecibo : subsecuente;
            return montoCalculado > 0 ? montoCalculado : montoCalculadoFallback;
        };

        const mapPolizaRespuesta = (poliza) => {
            const reciboPendiente = poliza.reciboPendiente || null;
            const numeroPagos = Number(poliza.numeroPagos) || obtenerNumeroRecibosPorTipo(
                poliza.tipoPago,
                Number(poliza.duracionMeses) || 12
            );
            const montoCalculado = calcularMontoCalculadoPorRecibo({
                ...poliza,
                numeroPagos
            });
            const montoRecibo = obtenerMontoRecibo(reciboPendiente, {
                ...poliza,
                montoAbono: montoCalculado,
                montoCalculado
            });
            const montoAlternativo = reciboPendiente
                ? obtenerMontoAlternativoRecibo(reciboPendiente, poliza)
                : null;
            const historialWhatsApp = reciboPendiente?.historialComentarios || [];
            const fechaUltimaAperturaWhatsApp = historialWhatsApp
                .filter(evento => evento.texto === 'Plantilla de WhatsApp abierta')
                .reduce((fecha, evento) => {
                    const fechaEvento = new Date(evento.fecha || 0).getTime();
                    return Math.max(fecha, Number.isFinite(fechaEvento) ? fechaEvento : 0);
                }, 0);
            const fechaUltimaConfirmacionWhatsApp = historialWhatsApp
                .filter(evento => evento.texto === 'Recordatorio enviado por WhatsApp')
                .reduce((fecha, evento) => {
                    const fechaEvento = new Date(evento.fecha || 0).getTime();
                    return Math.max(fecha, Number.isFinite(fechaEvento) ? fechaEvento : 0);
                }, 0);
            const fechaDesdeHistorial = obtenerFechaUltimoRecordatorioHoy(poliza);
            const fechaDesdeMensaje = mensajesPorTelefono.get(
                normalizarTelefonoCobranza(poliza.clienteTelefono)
            ) || null;
            const fechasRecordatorio = [fechaDesdeHistorial, fechaDesdeMensaje]
                .filter(fecha => fecha && fechaEsHoyMX(fecha));
            const fechaRecordatorioHoy = fechasRecordatorio.length
                ? new Date(Math.max(...fechasRecordatorio.map(fecha => fecha.getTime())))
                : null;
            return {
                polizaId: poliza._id,
                asesorId: poliza.asesorId,
                numeroPoliza: poliza.numeroPoliza,
                numeroSerie: poliza.numeroSerie || '',
                descripcionVehiculo: poliza.descripcionVehiculo || '',
                vehiculo: poliza.vehiculo || '',
                placas: poliza.placas || '',
                cliente: poliza.cliente || 'Sin nombre',
                telefono: poliza.clienteTelefono || '',
                email: poliza.clienteEmail || '',
                esCargoAutomatico: poliza.esCargoAutomatico === true,
                tieneDatosTarjeta: poliza.tieneDatosTarjeta === true,
                tipoSeguro: poliza.tipoSeguro,
                tipoPago: poliza.tipoPago,
                moneda: poliza.moneda || 'MXN',
                primaTotal: poliza.primaTotal,
                primerPago: poliza.primerPago,
                montoAbono: poliza.montoAbono,
                emisionEnPrimerPago: poliza.emisionEnPrimerPago !== false,
                primaNeta: poliza.primaNeta,
                recargoPagoFraccionado: poliza.recargoPagoFraccionado,
                gastosExpedicion: poliza.gastosExpedicion,
                numeroPagos,
                montoCalculado,
                fechas: poliza.fechas || {},
                enCerosSinRecibos: poliza.enCerosSinRecibos === true,
                montoPagar: montoRecibo,
                montoAlternativo,
                reciboPendiente: reciboPendiente ? {
                    _id: reciboPendiente._id,
                    tipoCobranza: reciboPendiente._tipoCobranza,
                    numeroRecibo: reciboPendiente.numeroRecibo,
                    periodoCobertura: reciboPendiente.periodoCobertura,
                    montoEsperado: reciboPendiente.montoEsperado,
                    referenciaPago: reciboPendiente.referenciaPago || '',
                    convenio: reciboPendiente.convenio || '',
                    cuentaPago: reciboPendiente.cuentaPago || '',
                    montoRecibo,
                    monto: reciboPendiente.monto,
                    montoCalculado,
                    fechaVencimientoRecibo: reciboPendiente.fechaVencimientoRecibo
                        || reciboPendiente.fechaVencimiento,
                    fechaFinGraciaRecibo: reciboPendiente.fechaFinGraciaRecibo,
                    comentarioCobranza: reciboPendiente.comentarioCobranza || '',
                    whatsappPendienteConfirmacion: fechaUltimaAperturaWhatsApp > fechaUltimaConfirmacionWhatsApp
                } : null,
                reciboPendienteIndex: poliza.reciboPendienteIndex,
                reciboPendienteTipo: poliza.reciboPendienteTipo,
                fechaFinGraciaRecibo: poliza.fechaFinGraciaRecibo,
                diasRestantesGracia: poliza.diasRestantesGracia,
                vencimiento: poliza.vencimiento,
                proximoPago: poliza.proximoPago,
                estado: poliza.estado,
                yaRenovada: poliza.yaRenovada === true,
                estadoPago: poliza.estadoPago,
                tipoGestion: poliza.tipoGestion,
                diasRestantes: poliza.diasRestantes,
                aseguradora: poliza.aseguradora,
                enlacePago: poliza.enlacePago || null,
                historialNotificaciones: poliza.historialNotificaciones || [],
                recordatorioEnviadoHoy: Boolean(fechaRecordatorioHoy),
                horaRecordatorioHoy: fechaRecordatorioHoy
                    ? fechaRecordatorioHoy.toLocaleTimeString('es-MX', {
                        timeZone: 'America/Monterrey',
                        hour: '2-digit',
                        minute: '2-digit',
                        hour12: true
                    })
                    : null
            };
        };

        const vencidas = (datos.vencidas || []).map(mapPolizaRespuesta);
        const cobrosHoy = (datos.cobrosHoy || []).map(mapPolizaRespuesta);
        const porVencer = (datos.porVencer || []).map(mapPolizaRespuesta);
        const registros = (datos.registros || []).map(mapPolizaRespuesta);
        const totalRegistros = datos.registrosCount?.[0]?.total || 0;

        const resultados = {
            success: true,
            fecha: hoyString,
            filters: {
                aseguradoras: aseguradoras.filter(Boolean).sort((a, b) => a.localeCompare(b, 'es'))
            },
            vencidas,
            cobrosHoy,
            porVencer,
            registros,
            totales: {
                vencidas: datos.vencidasCount?.[0]?.total || 0,
                cobrosHoy: datos.cobrosHoyCount?.[0]?.total || 0,
                porVencer: datos.porVencerCount?.[0]?.total || 0
            },
            pagination: {
                page,
                limit,
                registros: {
                    total: totalRegistros,
                    totalPages: Math.ceil(totalRegistros / limit)
                },
                vencidas: {
                    total: datos.vencidasCount?.[0]?.total || 0,
                    totalPages: Math.ceil((datos.vencidasCount?.[0]?.total || 0) / limit)
                },
                cobrosHoy: {
                    total: datos.cobrosHoyCount?.[0]?.total || 0,
                    totalPages: Math.ceil((datos.cobrosHoyCount?.[0]?.total || 0) / limit)
                },
                porVencer: {
                    total: datos.porVencerCount?.[0]?.total || 0,
                    totalPages: Math.ceil((datos.porVencerCount?.[0]?.total || 0) / limit)
                }
            }
        };

        res.json(resultados);
    } catch (error) {
        console.error('[obtenerCobranzaDiaria] Error:', error);
        res.status(500).json({ error: 'Error al obtener cobranza diaria', details: error.message });
    }
};

// ENDPOINT: Marcar póliza como resuelta en Cobranza Diaria
const marcarCobranzaResuelta = async (req, res) => {
    try {
        const { polizaId } = req.params;
        const empresaId = req.user.empresaId;
        const { resuelta } = req.body;

        const poliza = await Poliza.findOneAndUpdate(
            { _id: polizaId, empresaId, deletedAt: null },
            { 
                cobranzaResuelta: resuelta,
                fechaResolucionCobranza: resuelta ? new Date() : null
            },
            { new: true }
        );

        if (!poliza) {
            return res.status(404).json({ error: 'Póliza no encontrada' });
        }

        res.json({
            success: true,
            message: resuelta ? 'Póliza marcada como resuelta' : 'Póliza reactivada en cobranza',
            poliza
        });
    } catch (error) {
        console.error('[marcarCobranzaResuelta] Error:', error);
        res.status(500).json({ error: 'Error al marcar póliza como resuelta', details: error.message });
    }
};

// ENDPOINT: Enviar correo manual desde Cobranza Diaria
const enviarCorreoCobranzaDiaria = async (req, res) => {
    try {
        const { polizaId } = req.params;
        const empresaId = req.user.empresaId;

        const poliza = await Poliza.findOne({ _id: polizaId, empresaId, deletedAt: null });
        if (!poliza) {
            return res.status(404).json({ error: 'Póliza no encontrada' });
        }
        if (bloquearRecordatorioCargoAutomatico(res, poliza)) return;

        const { enviarEmail } = require('../services/notificationService');
        const Notificacion = require('../models/Notificacion');

        // Obtener destinatario (prioridad: clienteId, fallback a campos legacy)
        let destinatario = poliza.clienteEmail || 'correo_prueba@ejemplo.com';
        if (poliza.clienteId) {
            const Cliente = require('../models/Cliente');
            const cliente = await Cliente.findById(poliza.clienteId).lean();
            if (cliente && cliente.email) {
                destinatario = cliente.email;
            }
        }

        // Generar mensaje dinámico profesional
        let asunto = '';
        let cuerpo = '';
        let tipo = '';
        let montoPagar = 0;
        
        // Calcular monto a pagar
        if (poliza.primerPago && poliza.primerPago > 0) {
            montoPagar = poliza.primerPago;
        } else if (poliza.montoAbono && poliza.montoAbono > 0) {
            montoPagar = poliza.montoAbono;
        } else if (poliza.tipoPago === 'mensual') {
            montoPagar = poliza.primaTotal / 12;
        } else if (poliza.tipoPago === 'trimestral') {
            montoPagar = poliza.primaTotal / 4;
        } else {
            montoPagar = poliza.primaTotal;
        }
        
        const montoFormateado = formatearMontoPoliza(montoPagar, poliza.moneda);
        
        if (poliza.fechas?.vencimiento) {
            asunto = `Recordatorio de Pago de Póliza - EME Asesores`;
            
            let enlacePagoHTML = '';
            if (poliza.enlacePago) {
                enlacePagoHTML = `
                    <div style="text-align: center; margin: 25px 0;">
                        <a href="${poliza.enlacePago}" 
                           style="background-color: #007bff; color: white; padding: 12px 25px; 
                                  text-decoration: none; border-radius: 5px; font-weight: bold; 
                                  display: inline-block;">
                            Realizar Pago Online
                        </a>
                    </div>
                `;
            }
            
            cuerpo = `
                <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                    <div style="background-color: #003366; padding: 20px; text-align: center;">
                        <h1 style="color: white; margin: 0;">EME Asesores</h1>
                        <p style="color: #cce5ff; margin: 5px 0 0 0;">Seguros y Servicios Financieros</p>
                    </div>
                    
                    <div style="padding: 30px; background-color: #f8f9fa;">
                        <h2 style="color: #333; margin-top: 0;">Recordatorio de Pago de Póliza</h2>
                        
                        <p>Estimado(a) <strong>${poliza.cliente}</strong>,</p>
                        
                        <p>Le recordamos que su póliza requiere atención. A continuación presentamos los detalles:</p>
                        
                        <table style="width: 100%; border-collapse: collapse; margin: 20px 0;">
                            <tr style="background-color: #003366; color: white;">
                                <th style="padding: 12px; text-align: left; border: 1px solid #003366;">Concepto</th>
                                <th style="padding: 12px; text-align: left; border: 1px solid #003366;">Detalle</th>
                            </tr>
                            <tr>
                                <td style="padding: 12px; border: 1px solid #ddd;"><strong>Número de Póliza:</strong></td>
                                <td style="padding: 12px; border: 1px solid #ddd;">${poliza.numeroPoliza}</td>
                            </tr>
                            <tr style="background-color: #f2f2f2;">
                                <td style="padding: 12px; border: 1px solid #ddd;"><strong>Tipo de Seguro:</strong></td>
                                <td style="padding: 12px; border: 1px solid #ddd;">${poliza.tipoSeguro}</td>
                            </tr>
                            <tr>
                                <td style="padding: 12px; border: 1px solid #ddd;"><strong>Aseguradora:</strong></td>
                                <td style="padding: 12px; border: 1px solid #ddd;">${poliza.aseguradora || 'N/A'}</td>
                            </tr>
                            <tr>
                                <td style="padding: 12px; border: 1px solid #ddd;"><strong>Monto a Pagar:</strong></td>
                                <td style="padding: 12px; border: 1px solid #ddd; font-weight: bold; color: #28a745;">${montoFormateado}</td>
                            </tr>
                        </table>
                        
                        ${enlacePagoHTML}
                        
                        <p style="font-size: 14px; color: #666; margin-top: 25px;">
                            <strong>Información de Contacto:</strong><br>
                            Teléfono: 55-1234-5678<br>
                            Email: contacto@emeasesores.com
                        </p>
                        
                        <p style="font-size: 12px; color: #999; margin-top: 30px; text-align: center; border-top: 1px solid #ddd; padding-top: 15px;">
                            Este correo es un recordatorio automático. Si ya realizó su pago, puede ignorar este mensaje.
                        </p>
                    </div>
                </div>
            `;
            
            tipo = 'vencimiento_poliza';
        } else if (poliza.proximoPago) {
            asunto = `Recordatorio de Pago Pendiente - EME Asesores`;
            
            let enlacePagoHTML = '';
            if (poliza.enlacePago) {
                enlacePagoHTML = `
                    <div style="text-align: center; margin: 25px 0;">
                        <a href="${poliza.enlacePago}" 
                           style="background-color: #007bff; color: white; padding: 12px 25px; 
                                  text-decoration: none; border-radius: 5px; font-weight: bold; 
                                  display: inline-block;">
                            Realizar Pago Online
                        </a>
                    </div>
                `;
            }
            
            cuerpo = `
                <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                    <div style="background-color: #003366; padding: 20px; text-align: center;">
                        <h1 style="color: white; margin: 0;">EME Asesores</h1>
                        <p style="color: #cce5ff; margin: 5px 0 0 0;">Seguros y Servicios Financieros</p>
                    </div>
                    
                    <div style="padding: 30px; background-color: #f8f9fa;">
                        <h2 style="color: #333; margin-top: 0;">Recordatorio de Pago Pendiente</h2>
                        
                        <p>Estimado(a) <strong>${poliza.cliente}</strong>,</p>
                        
                        <p>Le recordamos que tiene un pago pendiente por su póliza de seguro. A continuación presentamos los detalles:</p>
                        
                        <table style="width: 100%; border-collapse: collapse; margin: 20px 0;">
                            <tr style="background-color: #003366; color: white;">
                                <th style="padding: 12px; text-align: left; border: 1px solid #003366;">Concepto</th>
                                <th style="padding: 12px; text-align: left; border: 1px solid #003366;">Detalle</th>
                            </tr>
                            <tr>
                                <td style="padding: 12px; border: 1px solid #ddd;"><strong>Número de Póliza:</strong></td>
                                <td style="padding: 12px; border: 1px solid #ddd;">${poliza.numeroPoliza}</td>
                            </tr>
                            <tr style="background-color: #f2f2f2;">
                                <td style="padding: 12px; border: 1px solid #ddd;"><strong>Tipo de Seguro:</strong></td>
                                <td style="padding: 12px; border: 1px solid #ddd;">${poliza.tipoSeguro}</td>
                            </tr>
                            <tr style="background-color: #f2f2f2;">
                                <td style="padding: 12px; border: 1px solid #ddd;"><strong>Monto a Pagar:</strong></td>
                                <td style="padding: 12px; border: 1px solid #ddd; font-weight: bold; color: #28a745;">${montoFormateado}</td>
                            </tr>
                        </table>
                        
                        ${enlacePagoHTML}
                        
                        <p style="font-size: 14px; color: #666; margin-top: 25px;">
                            <strong>Información de Contacto:</strong><br>
                            Teléfono: 55-1234-5678<br>
                            Email: contacto@emeasesores.com
                        </p>
                        
                        <p style="font-size: 12px; color: #999; margin-top: 30px; text-align: center; border-top: 1px solid #ddd; padding-top: 15px;">
                            Este correo es un recordatorio automático. Si ya realizó su pago, puede ignorar este mensaje.
                        </p>
                    </div>
                </div>
            `;
            
            tipo = 'pago_pendiente';
        } else {
            asunto = `Recordatorio de Póliza - EME Asesores`;
            cuerpo = `
                <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                    <div style="background-color: #003366; padding: 20px; text-align: center;">
                        <h1 style="color: white; margin: 0;">EME Asesores</h1>
                        <p style="color: #cce5ff; margin: 5px 0 0 0;">Seguros y Servicios Financieros</p>
                    </div>
                    
                    <div style="padding: 30px; background-color: #f8f9fa;">
                        <h2 style="color: #333; margin-top: 0;">Recordatorio de Póliza</h2>
                        
                        <p>Estimado(a) <strong>${poliza.cliente}</strong>,</p>
                        
                        <p>Le recordamos sobre su póliza de seguro con EME Asesores:</p>
                        
                        <table style="width: 100%; border-collapse: collapse; margin: 20px 0;">
                            <tr style="background-color: #003366; color: white;">
                                <th style="padding: 12px; text-align: left; border: 1px solid #003366;">Concepto</th>
                                <th style="padding: 12px; text-align: left; border: 1px solid #003366;">Detalle</th>
                            </tr>
                            <tr>
                                <td style="padding: 12px; border: 1px solid #ddd;"><strong>Número de Póliza:</strong></td>
                                <td style="padding: 12px; border: 1px solid #ddd;">${poliza.numeroPoliza}</td>
                            </tr>
                            <tr style="background-color: #f2f2f2;">
                                <td style="padding: 12px; border: 1px solid #ddd;"><strong>Tipo de Seguro:</strong></td>
                                <td style="padding: 12px; border: 1px solid #ddd;">${poliza.tipoSeguro}</td>
                            </tr>
                        </table>
                        
                        <p style="font-size: 14px; color: #666; margin-top: 25px;">
                            <strong>Información de Contacto:</strong><br>
                            Teléfono: 55-1234-5678<br>
                            Email: contacto@emeasesores.com
                        </p>
                        
                        <p style="font-size: 12px; color: #999; margin-top: 30px; text-align: center; border-top: 1px solid #ddd; padding-top: 15px;">
                            Este correo es un recordatorio automático.
                        </p>
                    </div>
                </div>
            `;
            tipo = 'recordatorio_manual';
        }

        cuerpo = construirCorreoCobranza({
            cliente: poliza.cliente,
            mensaje: tipo === 'vencimiento_poliza'
                ? 'Le recordamos que su póliza requiere atención. Contacte a su asesor si necesita apoyo con la renovación.'
                : tipo === 'pago_pendiente'
                    ? 'Le recordamos amablemente que tiene un pago pendiente. Si ya realizó el pago, puede hacer caso omiso a este mensaje.'
                    : 'Le compartimos la información de su póliza. Si necesita ayuda, contacte a su asesor.',
            numeroPoliza: poliza.numeroPoliza,
            aseguradora: poliza.aseguradora,
            monto: montoFormateado,
            enlacePago: poliza.enlacePago
        });

        // Crear registro de notificación
        const registro = new Notificacion({ 
            empresaId, 
            polizaId: poliza._id, 
            tipo, 
            canal: 'email', 
            destinatario, 
            mensaje,
            enviadoManualmente: true // MARCA DE ENVÍO MANUAL
        });

        try {
            await enviarEmail({
                empresaId,
                destinatario,
                asunto: tipo === 'vencimiento_poliza' ? 'Recordatorio de Póliza' : 'Recordatorio de Pago',
                cuerpo
            });
            
            registro.estado = 'enviada';
            registro.fechaEnvio = new Date();
            
            // Agregar al historial de notificaciones de la póliza
            if (!poliza.historialNotificaciones) {
                poliza.historialNotificaciones = [];
            }
            
            const entradaHistorial = {
                fecha: new Date(),
                tipo,
                canal: 'email',
                mensaje,
                estado: 'enviada',
                enviadoManualmente: true, // MARCA DE ENVÍO MANUAL
                diasRestantes: poliza.fechas?.vencimiento ? Math.ceil((new Date(poliza.fechas.vencimiento) - hoy) / (1000 * 60 * 60 * 24)) : 0
            };
            
            poliza.historialNotificaciones.push(entradaHistorial);
            await poliza.save();
            
            await registro.save();
            
            res.json({ 
                success: true, 
                message: 'Correo enviado manualmente correctamente',
                enviadoManualmente: true
            });
        } catch (e) {
            registro.estado = 'fallida';
            registro.errorDetalle = e.message;
            registro.enviadoManualmente = true;
            await registro.save();
            
            res.status(500).json({ error: 'Error al enviar correo manual', details: e.message });
        }
    } catch (error) {
        console.error('[enviarCorreoCobranzaDiaria] Error:', error);
        res.status(500).json({ error: 'Error al enviar correo manual', details: error.message });
    }
};

const renovarPolizaManual = async (req, res) => {
    let nuevaPoliza;
    let polizaAnterior;
    let estadoAnterior;
    let yaRenovadaAnterior;
    try {
        const { id } = req.params;
        const empresaId = req.user.empresaId;
        const asesorId = req.user._id || req.user.id;
        const empresa = await Empresa.findById(empresaId);
        if (!empresa) {
            return res.status(404).json({ error: 'Empresa no encontrada' });
        }
        if (!empresa.moduloSeguros) {
            return res.status(403).json({ error: 'El módulo de seguros no está activado para esta empresa' });
        }

        polizaAnterior = await Poliza.findOne({ _id: id, empresaId, deletedAt: null })
            .select('+datosTarjeta');

        if (!polizaAnterior) {
            return res.status(404).json({ error: 'Póliza no encontrada' });
        }

        if (
            req.user.role !== 'admin'
            && String(polizaAnterior.asesorId) !== String(asesorId)
        ) {
            return res.status(403).json({ error: 'No tienes permiso para renovar esta póliza' });
        }

        const numeroPoliza = String(req.body.numeroPoliza || '').trim();
        const fechaInicio = normalizarFechaLocal(req.body.vigenciaInicio || req.body.fechaInicio);
        const fechaVencimiento = normalizarFechaLocal(req.body.vigenciaFin || req.body.fechaVencimiento);
        const primaNeta = Number(req.body.primaNeta);
        const primaTotal = Number(req.body.primaTotal);

        if (!numeroPoliza) {
            return res.status(400).json({ error: 'El nuevo número de póliza es obligatorio' });
        }
        if (!fechaInicio || !fechaVencimiento || fechaVencimiento <= fechaInicio) {
            return res.status(400).json({ error: 'Las fechas de vigencia no son válidas' });
        }
        if (
            req.body.primaNeta === '' || req.body.primaNeta == null
            || req.body.primaTotal === '' || req.body.primaTotal == null
            || !Number.isFinite(primaNeta) || primaNeta < 0
            || !Number.isFinite(primaTotal) || primaTotal < 0
        ) {
            return res.status(400).json({ error: 'Prima neta y prima total deben ser montos válidos mayores o iguales a cero' });
        }

        estadoAnterior = polizaAnterior.estado;
        yaRenovadaAnterior = polizaAnterior.yaRenovada;
        nuevaPoliza = new Poliza({
            empresaId,
            asesorId: polizaAnterior.asesorId || asesorId,
            asesorNombre: polizaAnterior.asesorNombre || 'General',
            clienteId: polizaAnterior.clienteId,
            polizaAnteriorId: polizaAnterior._id,
            tipoPoliza: polizaAnterior.tipoPoliza || 'Individual',
            unidadesFlotilla: (polizaAnterior.unidadesFlotilla || []).map(unidad =>
                unidad.toObject ? unidad.toObject() : { ...unidad }
            ),
            numeroPoliza,
            cliente: polizaAnterior.cliente,
            clienteEmail: polizaAnterior.clienteEmail,
            clienteTelefono: polizaAnterior.clienteTelefono,
            numeroSerie: polizaAnterior.numeroSerie,
            descripcionVehiculo: polizaAnterior.descripcionVehiculo,
            vehiculo: polizaAnterior.vehiculo,
            placas: polizaAnterior.placas,
            motor: polizaAnterior.motor,
            tipoPago: polizaAnterior.tipoPago,
            conductoPago: polizaAnterior.conductoPago,
            esCargoAutomatico: polizaAnterior.esCargoAutomatico === true,
            datosTarjeta: polizaAnterior.esCargoAutomatico === true
                ? cifrarReferenciaTarjeta(polizaAnterior.datosTarjeta || '')
                : '',
            duracionMeses: polizaAnterior.duracionMeses,
            tipoSeguro: polizaAnterior.tipoSeguro,
            aseguradora: polizaAnterior.aseguradora,
            inciso: polizaAnterior.inciso,
            paquete: polizaAnterior.paquete,
            fechas: { inicio: fechaInicio, vencimiento: fechaVencimiento },
            primaNeta,
            primaTotal,
            moneda: polizaAnterior.moneda,
            otrosServiciosContratados: polizaAnterior.otrosServiciosContratados,
            gastosExpedicion: polizaAnterior.gastosExpedicion,
            recargoPagoFraccionado: polizaAnterior.recargoPagoFraccionado,
            iva: polizaAnterior.iva,
            emisionEnPrimerPago: polizaAnterior.emisionEnPrimerPago,
            estado: 'Activa',
            estadoPago: 'pendiente',
            pagos: [],
            recibos: [],
            proximoPago: fechaInicio
        });

        nuevaPoliza.recibos = generarCalendarioRecibos(
            nuevaPoliza.primaTotal,
            fechaInicio,
            nuevaPoliza.tipoPago,
            nuevaPoliza.primerPago,
            nuevaPoliza.montoAbono,
            {
                duracionMeses: nuevaPoliza.duracionMeses,
                primaNeta: nuevaPoliza.primaNeta,
                otrosServiciosContratados: nuevaPoliza.otrosServiciosContratados,
                recargos: nuevaPoliza.recargoPagoFraccionado,
                gastosExpedicion: nuevaPoliza.gastosExpedicion,
                emisionEnPrimerPago: nuevaPoliza.emisionEnPrimerPago
            }
        );
        if (req.body.montoPrimerReciboManual !== undefined
            && req.body.montoPrimerReciboManual !== null) {
            nuevaPoliza.recibos = reestructurarRecibosPorPrimerMonto(
                nuevaPoliza.recibos,
                nuevaPoliza.primaTotal,
                Number(req.body.montoPrimerReciboManual),
                {
                    primaNeta: nuevaPoliza.primaNeta,
                    otrosServiciosContratados: nuevaPoliza.otrosServiciosContratados,
                    gastosExpedicion: nuevaPoliza.gastosExpedicion,
                    recargos: nuevaPoliza.recargoPagoFraccionado,
                    montoAbono: nuevaPoliza.montoAbono,
                    primerPago: nuevaPoliza.primerPago,
                    emisionEnPrimerPago: nuevaPoliza.emisionEnPrimerPago,
                    recalcularPagoNeto: true
                }
            );
        }
        const errorImportes = validarImportesRecibos(nuevaPoliza.recibos, nuevaPoliza.primaTotal);
        if (errorImportes) {
            return res.status(400).json({ error: errorImportes });
        }
        const primerReciboPendiente = nuevaPoliza.recibos.find(
            recibo => recibo.estadoRecibo === 'pendiente'
        );
        if (primerReciboPendiente) {
            nuevaPoliza.proximoPago = primerReciboPendiente.fechaVencimientoRecibo;
        }

        await nuevaPoliza.save();
        const vencimientoAnterior = polizaAnterior.fechas?.vencimiento
            ? new Date(polizaAnterior.fechas.vencimiento)
            : null;
        polizaAnterior.yaRenovada = true;
        polizaAnterior.estado = vencimientoAnterior
            && !Number.isNaN(vencimientoAnterior.getTime())
            && vencimientoAnterior > new Date()
            ? 'Activa'
            : 'Renovada';
        await polizaAnterior.save();

        return res.status(201).json({
            success: true,
            message: 'Renovación manual realizada exitosamente',
            poliza: nuevaPoliza,
            polizaAntigua: {
                id: polizaAnterior._id,
                estado: polizaAnterior.estado,
                yaRenovada: polizaAnterior.yaRenovada
            }
        });
    } catch (error) {
        if (polizaAnterior && estadoAnterior !== undefined) {
            try {
                polizaAnterior.estado = estadoAnterior;
                polizaAnterior.yaRenovada = yaRenovadaAnterior;
                await polizaAnterior.save();
            } catch (restoreError) {
                console.error('[renovarPolizaManual] No se pudo restaurar el estado anterior:', restoreError);
            }
        }
        if (nuevaPoliza?._id) {
            try {
                await Poliza.deleteOne({ _id: nuevaPoliza._id, empresaId: req.user.empresaId });
            } catch (cleanupError) {
                console.error('[renovarPolizaManual] No se pudo revertir la nueva póliza:', cleanupError);
            }
        }
        console.error('[renovarPolizaManual] Error:', error);
        if (error.code === 11000) {
            return res.status(409).json({ error: 'Ya existe una póliza con ese número en esta empresa' });
        }
        return res.status(error.statusCode || 500).json({
            error: error.statusCode ? error.message : 'Error al renovar póliza manualmente',
            details: error.statusCode ? undefined : error.message
        });
    }
};

const renovarPoliza = async (req, res) => {
    let polizaViejaParaRestaurar = null;
    let estadoAnteriorPoliza = null;
    let yaRenovadaAnterior = null;
    let nuevaPolizaGuardada = false;
    try {
        const { id } = req.params;
        const empresaId = req.user.empresaId;
        const asesorId = req.user._id || req.user.id;
        const userRole = req.user.role;

        // Validar que la empresa tenga el módulo de seguros activado
        const Empresa = require('../models/Empresa');
        const empresa = await Empresa.findById(empresaId);
        if (!empresa) {
            return res.status(404).json({ error: 'Empresa no encontrada' });
        }

        if (!empresa.moduloSeguros) {
            return res.status(403).json({ error: 'El módulo de seguros no está activado para esta empresa' });
        }

        // Buscar póliza antigua
        const polizaAntigua = await Poliza.findOne({ _id: id, empresaId, deletedAt: null })
            .select('+datosTarjeta');

        if (!polizaAntigua) {
            return res.status(404).json({ error: 'Póliza no encontrada' });
        }
        const cargoAutomatico = validarCamposCargoAutomatico(req.body);
        if (cargoAutomatico.error) {
            return res.status(400).json({ error: cargoAutomatico.error });
        }
        const asesorOriginal = polizaAntigua.asesorId
            ? await Usuario.findOne({ _id: polizaAntigua.asesorId, empresaId }).select('username nombre email').lean()
            : null;

        // RBAC: Verificar que el asesor tenga acceso a la póliza (si no es admin)
        if (userRole !== 'admin' && polizaAntigua.asesorId.toString() !== asesorId.toString()) {
            return res.status(403).json({ error: 'No tienes permiso para renovar esta póliza' });
        }

        polizaViejaParaRestaurar = polizaAntigua;
        estadoAnteriorPoliza = polizaAntigua.estado;
        yaRenovadaAnterior = polizaAntigua.yaRenovada;
        const vencimientoAnterior = polizaAntigua.fechas?.vencimiento
            ? new Date(polizaAntigua.fechas.vencimiento)
            : null;
        polizaAntigua.yaRenovada = true;
        polizaAntigua.estado = vencimientoAnterior
            && !Number.isNaN(vencimientoAnterior.getTime())
            && vencimientoAnterior > new Date()
            ? 'Activa'
            : 'Renovada';
        await polizaAntigua.save();

        // PREPARACIÓN DE DATOS
        let datosNuevaPoliza = {};
        let usarImportesUnidadesRenovacion = req.body.unidadesFlotillaExtraidasPdf === true;

        if (req.file) {
            const datosExtraidos = await pdfPolizaExtractor.extraerDatosPolizaPdf(req.file.buffer);
            const inicioSolicitado = req.body.fechaInicio || req.body['fechas[inicio]'];
            const vencimientoSolicitado = req.body.fechaVencimiento || req.body['fechas[vencimiento]'];
            const inicioNuevo = normalizarFechaLocal(inicioSolicitado)
                || normalizarFechaLocal(datosExtraidos.inicioVigencia);
            const vencimientoNuevo = normalizarFechaLocal(vencimientoSolicitado)
                || normalizarFechaLocal(datosExtraidos.finVigencia);
            if (!inicioNuevo || !vencimientoNuevo) {
                throw Object.assign(new Error('No se pudieron determinar las fechas de la nueva póliza.'), { statusCode: 400 });
            }

            const primaTotalExtraida = Number(datosExtraidos.primaTotal);
            const primaNetaExtraida = Number(datosExtraidos.primaNeta);
            const unidadesBody = Array.isArray(req.body.unidadesFlotilla) ? req.body.unidadesFlotilla : [];
            const unidadesPdf = Array.isArray(datosExtraidos.unidadesFlotilla) ? datosExtraidos.unidadesFlotilla : [];
            const unidadesEntradaNueva = req.body.unidadesFlotillaExtraidasPdf === false
                ? unidadesPdf
                : unidadesBody.length ? unidadesBody : unidadesPdf;
            usarImportesUnidadesRenovacion = req.body.unidadesFlotillaExtraidasPdf === false
                ? unidadesPdf.length > 1
                : unidadesBody.length > 1 || unidadesPdf.length > 1;
            const unidadesDetectadas = unidadesEntradaNueva.length
                ? normalizarListaUnidadesFlotilla(fusionarUnidadesRenovacion(
                    unidadesEntradaNueva,
                    polizaAntigua.unidadesFlotilla || []
                ))
                : [];
            const flotillaAnterior = polizaAntigua.tipoPoliza === 'Flotilla'
                || (polizaAntigua.unidadesFlotilla || []).length > 1;
            const unidadIndividualExtraida = unidadesDetectadas.length === 1 && !flotillaAnterior
                ? unidadesDetectadas[0]
                : null;
            const esFlotillaNueva = unidadesDetectadas.length > 1
                || flotillaAnterior
                || (unidadesDetectadas.length === 0
                    && (req.body.tipoPoliza === 'Flotilla' || datosExtraidos.esFlotilla === true));
            const unidadesNormalizadas = esFlotillaNueva
                ? unidadesDetectadas.length
                    ? unidadesDetectadas
                    : normalizarListaUnidadesFlotilla((polizaAntigua.unidadesFlotilla || []).map(unidad =>
                        unidad.toObject ? unidad.toObject() : { ...unidad }
                    ))
                : unidadesDetectadas.length > 1 ? unidadesDetectadas : [];
            const primaTotalPdf = usarImportesUnidadesRenovacion && unidadesDetectadas.length > 1
                ? sumarPrimaUnidadesFlotilla(unidadesNormalizadas, 'primaTotal')
                : req.body.primaTotal !== undefined && req.body.primaTotal !== ''
                    ? Number(req.body.primaTotal)
                    : Number.isFinite(primaTotalExtraida)
                        ? primaTotalExtraida
                        : unidadIndividualExtraida?.primaTotal ?? 0;
            const primaNetaPdf = usarImportesUnidadesRenovacion && unidadesDetectadas.length > 1
                ? sumarPrimaUnidadesFlotilla(unidadesNormalizadas, 'primaNeta')
                : req.body.primaNeta != null && req.body.primaNeta !== ''
                    ? Number(req.body.primaNeta)
                    : Number.isFinite(primaNetaExtraida)
                        ? primaNetaExtraida
                        : unidadIndividualExtraida?.primaNeta ?? 0;
            const vehiculoExtraido = primerTextoVehiculoRenovacion(
                datosExtraidos.vehiculo,
                [datosExtraidos.vehiculo, datosExtraidos.modelo].filter(Boolean).join(' ')
            );
            datosNuevaPoliza = {
                numeroPoliza: req.body.numeroPoliza || datosExtraidos.numeroPoliza || polizaAntigua.numeroPoliza,
                cliente: polizaAntigua.cliente,
                clienteEmail: polizaAntigua.clienteEmail,
                clienteTelefono: polizaAntigua.clienteTelefono,
                numeroSerie: primerTextoVehiculoRenovacion(req.body.numeroSerie, datosExtraidos.numeroSerie, datosExtraidos.serie, unidadIndividualExtraida?.serie, polizaAntigua.numeroSerie),
                descripcionVehiculo: primerTextoVehiculoRenovacion(
                    req.body.descripcionVehiculo,
                    datosExtraidos.descripcionVehiculo,
                    [datosExtraidos.vehiculo, datosExtraidos.modelo].filter(Boolean).join(' '),
                    [unidadIndividualExtraida?.vehiculo, unidadIndividualExtraida?.modelo].filter(Boolean).join(' '),
                    polizaAntigua.descripcionVehiculo
                ),
                vehiculo: primerTextoVehiculoRenovacion(req.body.vehiculo, vehiculoExtraido, unidadIndividualExtraida?.vehiculo, polizaAntigua.vehiculo, polizaAntigua.descripcionVehiculo),
                placas: primerTextoVehiculoRenovacion(req.body.placas, datosExtraidos.placas, unidadIndividualExtraida?.placas, polizaAntigua.placas),
                motor: primerTextoVehiculoRenovacion(req.body.motor, datosExtraidos.motor, unidadIndividualExtraida?.motor, polizaAntigua.motor),
                tipoPago: req.body.tipoPago || (datosExtraidos.formaPago ? datosExtraidos.tipoPago : polizaAntigua.tipoPago),
                tipoSeguro: req.body.tipoSeguro || polizaAntigua.tipoSeguro,
                aseguradora: datosExtraidos.aseguradora || polizaAntigua.aseguradora,
                inciso: req.body.inciso || polizaAntigua.inciso,
                paquete: req.body.paquete || polizaAntigua.paquete,
                tipoPoliza: esFlotillaNueva ? 'Flotilla' : 'Individual',
                unidadesFlotilla: unidadesNormalizadas,
                cantidadUnidadesActivas: unidadesNormalizadas.length,
                primaTotal: primaTotalPdf,
                moneda: datosExtraidos.moneda || polizaAntigua.moneda || 'MXN',
                primaNeta: primaNetaPdf,
                gastosExpedicion: Number(datosExtraidos.gastosExpedicion ?? datosExtraidos.derechoPoliza ?? 0),
                recargoPagoFraccionado: Number(datosExtraidos.recargoPagoFraccionado ?? datosExtraidos.recargos ?? 0),
                iva: Number(datosExtraidos.iva ?? 0),
                emisionEnPrimerPago: polizaAntigua.emisionEnPrimerPago || false,
                primerPago: req.body.primerPago ?? datosExtraidos.primerPago ?? polizaAntigua.primerPago,
                proximoPago: req.body.proximoPago || datosExtraidos.proximoPago || null,
                montoAbono: polizaAntigua.montoAbono,
                fechas: {
                    inicio: inicioNuevo,
                    vencimiento: vencimientoNuevo
                }
            };
        } else {
            // ESCENARIO B: Carga manual desde req.body
            const {
                numeroPoliza,
                fechas,
                primaTotal,
                primaNeta,
                tipoPago,
                primerPago,
                montoAbono,
                tipoSeguro,
                aseguradora,
                inciso,
                paquete
            } = req.body;
            const fechasSolicitadas = fechas || {};

            datosNuevaPoliza = {
                numeroPoliza: numeroPoliza || polizaAntigua.numeroPoliza,
                fechas: {
                    inicio: normalizarFechaLocal(req.body.fechaInicio || fechasSolicitadas.inicio) || polizaAntigua.fechas?.inicio,
                    vencimiento: normalizarFechaLocal(req.body.fechaVencimiento || fechasSolicitadas.vencimiento) || polizaAntigua.fechas?.vencimiento
                },
                primaTotal: Number(primaTotal) || polizaAntigua.primaTotal,
                moneda: polizaAntigua.moneda || 'MXN',
                primaNeta: primaNeta != null && primaNeta !== '' ? Number(primaNeta) : polizaAntigua.primaNeta || 0,
                gastosExpedicion: req.body.gastosExpedicion != null && req.body.gastosExpedicion !== ''
                    ? Number(req.body.gastosExpedicion)
                    : polizaAntigua.gastosExpedicion || 0,
                emisionEnPrimerPago: polizaAntigua.emisionEnPrimerPago || false,
                tipoPago: tipoPago || polizaAntigua.tipoPago,
                conductoPago: req.body.conductoPago || polizaAntigua.conductoPago || '',
                primerPago: primerPago || polizaAntigua.primerPago,
                montoAbono: montoAbono || polizaAntigua.montoAbono,
                tipoSeguro: tipoSeguro || polizaAntigua.tipoSeguro,
                aseguradora: aseguradora || polizaAntigua.aseguradora,
                inciso: inciso || polizaAntigua.inciso,
                paquete: paquete || polizaAntigua.paquete,
                cliente: polizaAntigua.cliente,
                clienteEmail: polizaAntigua.clienteEmail,
                clienteTelefono: polizaAntigua.clienteTelefono
            };
        }

        const montoRenovacion = (campo, respaldo) => {
            if (req.body[campo] === undefined || req.body[campo] === null || req.body[campo] === '') {
                return Number(respaldo) || 0;
            }
            const monto = Number(req.body[campo]);
            if (!Number.isFinite(monto) || monto < 0) {
                throw Object.assign(new Error(`El campo ${campo} debe ser un monto válido.`), { statusCode: 400 });
            }
            return monto;
        };
        const unidadesBodyRenovacion = Array.isArray(req.body.unidadesFlotilla)
            ? req.body.unidadesFlotilla
            : [];
        const unidadesDatosRenovacion = Array.isArray(datosNuevaPoliza.unidadesFlotilla)
            ? datosNuevaPoliza.unidadesFlotilla
            : [];
        const unidadesNuevasRenovacion = unidadesBodyRenovacion.length
            ? unidadesBodyRenovacion
            : unidadesDatosRenovacion.length ? unidadesDatosRenovacion : null;
        const unidadesOriginalesRenovacion = (polizaAntigua.unidadesFlotilla || []).map(unidad =>
            unidad.toObject ? unidad.toObject() : { ...unidad }
        );
        const flotillaAnteriorRenovacion = polizaAntigua.tipoPoliza === 'Flotilla'
            || unidadesOriginalesRenovacion.length > 1;
        const unidadesRenovacionEntrada = unidadesNuevasRenovacion
            ? normalizarListaUnidadesFlotilla(fusionarUnidadesRenovacion(
                unidadesNuevasRenovacion,
                unidadesOriginalesRenovacion
            ))
            : unidadesOriginalesRenovacion;
        const unidadIndividualRenovacion = unidadesRenovacionEntrada.length === 1 && !flotillaAnteriorRenovacion
            ? unidadesRenovacionEntrada[0]
            : null;
        const unidadesRenovacion = unidadIndividualRenovacion ? [] : unidadesRenovacionEntrada;
        const tipoPolizaRenovacion = unidadesRenovacion.length > 1 || flotillaAnteriorRenovacion
            ? 'Flotilla'
            : unidadIndividualRenovacion
                ? 'Individual'
                : req.body.tipoPoliza
            || datosNuevaPoliza.tipoPoliza
            || polizaAntigua.tipoPoliza
            || 'Individual';
        const proximoPagoSolicitadoRenovacion = Object.prototype.hasOwnProperty.call(req.body, 'proximoPago')
            ? req.body.proximoPago
            : datosNuevaPoliza.proximoPago;
        const proximoPagoRenovacion = proximoPagoSolicitadoRenovacion
            ? normalizarFechaLocal(proximoPagoSolicitadoRenovacion)
            : null;
        if (proximoPagoSolicitadoRenovacion && !proximoPagoRenovacion) {
            throw Object.assign(new Error('La fecha del próximo pago no es válida.'), { statusCode: 400 });
        }
        datosNuevaPoliza = {
            ...datosNuevaPoliza,
            numeroPoliza: req.body.numeroPoliza || datosNuevaPoliza.numeroPoliza || polizaAntigua.numeroPoliza,
            cliente: polizaAntigua.cliente,
            clienteEmail: polizaAntigua.clienteEmail,
            clienteTelefono: polizaAntigua.clienteTelefono,
            tipoPoliza: tipoPolizaRenovacion,
            unidadesFlotilla: unidadesRenovacion,
            cantidadUnidadesActivas: unidadesRenovacion.filter(unidad => unidad.estado === 'activa').length,
            numeroSerie: primerTextoVehiculoRenovacion(req.body.numeroSerie, unidadIndividualRenovacion?.serie, datosNuevaPoliza.numeroSerie, polizaAntigua.numeroSerie),
            descripcionVehiculo: primerTextoVehiculoRenovacion(
                req.body.descripcionVehiculo,
                [unidadIndividualRenovacion?.vehiculo, unidadIndividualRenovacion?.modelo].filter(Boolean).join(' '),
                datosNuevaPoliza.descripcionVehiculo,
                polizaAntigua.descripcionVehiculo
            ),
            vehiculo: primerTextoVehiculoRenovacion(req.body.vehiculo, unidadIndividualRenovacion?.vehiculo, datosNuevaPoliza.vehiculo, polizaAntigua.vehiculo, polizaAntigua.descripcionVehiculo),
            placas: primerTextoVehiculoRenovacion(req.body.placas, unidadIndividualRenovacion?.placas, datosNuevaPoliza.placas, polizaAntigua.placas),
            motor: primerTextoVehiculoRenovacion(req.body.motor, unidadIndividualRenovacion?.motor, datosNuevaPoliza.motor, polizaAntigua.motor),
            tipoPago: req.body.tipoPago || datosNuevaPoliza.tipoPago || polizaAntigua.tipoPago,
            conductoPago: req.body.conductoPago ?? polizaAntigua.conductoPago ?? '',
            tipoSeguro: req.body.tipoSeguro || polizaAntigua.tipoSeguro,
            aseguradora: req.body.aseguradora || polizaAntigua.aseguradora,
            inciso: req.body.inciso || datosNuevaPoliza.inciso || polizaAntigua.inciso,
            paquete: req.body.paquete || datosNuevaPoliza.paquete || polizaAntigua.paquete,
            primaTotal: tipoPolizaRenovacion === 'Flotilla'
                && unidadesRenovacion.length > 0
                && usarImportesUnidadesRenovacion
                ? sumarPrimaUnidadesFlotilla(unidadesRenovacion, 'primaTotal')
                : montoRenovacion('primaTotal', datosNuevaPoliza.primaTotal ?? unidadIndividualRenovacion?.primaTotal ?? polizaAntigua.primaTotal),
            primaNeta: tipoPolizaRenovacion === 'Flotilla'
                && unidadesRenovacion.length > 0
                && usarImportesUnidadesRenovacion
                ? sumarPrimaUnidadesFlotilla(unidadesRenovacion, 'primaNeta')
                : montoRenovacion('primaNeta', datosNuevaPoliza.primaNeta ?? unidadIndividualRenovacion?.primaNeta ?? polizaAntigua.primaNeta),
            otrosServiciosContratados: montoRenovacion('otrosServiciosContratados', req.body.otrosServiciosContratados ?? polizaAntigua.otrosServiciosContratados),
            gastosExpedicion: montoRenovacion('gastosExpedicion', datosNuevaPoliza.gastosExpedicion ?? polizaAntigua.gastosExpedicion),
            recargoPagoFraccionado: montoRenovacion('recargoPagoFraccionado', datosNuevaPoliza.recargoPagoFraccionado ?? polizaAntigua.recargoPagoFraccionado),
            iva: montoRenovacion('iva', datosNuevaPoliza.iva ?? polizaAntigua.iva),
            moneda: req.body.moneda || polizaAntigua.moneda || 'MXN',
            emisionEnPrimerPago: req.body.emisionEnPrimerPago ?? polizaAntigua.emisionEnPrimerPago ?? false,
            primerPago: montoRenovacion('primerPago', datosNuevaPoliza.primerPago ?? polizaAntigua.primerPago),
            proximoPago: proximoPagoRenovacion,
            montoAbono: montoRenovacion('montoAbono', datosNuevaPoliza.montoAbono ?? polizaAntigua.montoAbono)
        };
        const esCargoAutomatico = cargoAutomatico.campos.esCargoAutomatico
            ?? (polizaAntigua.esCargoAutomatico === true);
        datosNuevaPoliza.esCargoAutomatico = esCargoAutomatico;
        if (esCargoAutomatico) {
            datosNuevaPoliza.datosTarjeta = Object.prototype.hasOwnProperty.call(
                cargoAutomatico.campos,
                'datosTarjeta'
            )
                ? cryptoHelper.encrypt(cargoAutomatico.campos.datosTarjeta)
                : cifrarReferenciaTarjeta(polizaAntigua.datosTarjeta || '');
        } else {
            datosNuevaPoliza.datosTarjeta = '';
        }

        const calcularDuracionPorVigencia = (inicio, fin) => {
            const fechaInicio = inicio ? new Date(inicio) : null;
            const fechaFin = fin ? new Date(fin) : null;
            if (!fechaInicio || !fechaFin || Number.isNaN(fechaInicio.getTime()) || Number.isNaN(fechaFin.getTime())
                || fechaFin < fechaInicio) return null;
            const meses = (fechaFin.getFullYear() - fechaInicio.getFullYear()) * 12
                + fechaFin.getMonth() - fechaInicio.getMonth()
                + (fechaFin.getDate() > fechaInicio.getDate() ? 1 : 0);
            return Math.max(1, meses);
        };
        const duracionPorVigencia = calcularDuracionPorVigencia(
            datosNuevaPoliza.fechas?.inicio,
            datosNuevaPoliza.fechas?.vencimiento
        );
        const duracionMesesNueva = normalizarDuracionMeses(
            req.body.duracionMeses ?? datosNuevaPoliza.duracionMeses ?? duracionPorVigencia ?? polizaAntigua.duracionMeses
        );
        if (duracionMesesNueva === null) {
            throw Object.assign(
                new Error('La duración debe ser un número entero de meses igual o mayor a 1.'),
                { statusCode: 400 }
            );
        }
        datosNuevaPoliza.duracionMeses = duracionMesesNueva;
        const primaTotalRenovacion = tipoPolizaRenovacion === 'Flotilla'
            && unidadesRenovacion.length > 0
            && usarImportesUnidadesRenovacion
            ? sumarPrimaUnidadesFlotilla(unidadesRenovacion, 'primaTotal')
            : montoRenovacion('primaTotal', datosNuevaPoliza.primaTotal ?? polizaAntigua.primaTotal);
        const primaNetaRenovacion = tipoPolizaRenovacion === 'Flotilla'
            && unidadesRenovacion.length > 0
            && usarImportesUnidadesRenovacion
            ? sumarPrimaUnidadesFlotilla(unidadesRenovacion, 'primaNeta')
            : montoRenovacion('primaNeta', datosNuevaPoliza.primaNeta ?? polizaAntigua.primaNeta);
        const numeroPagosRenovacion = obtenerNumeroRecibosPorTipo(tipoPagoRenovacion, duracionMesesNueva);
        const primerPagoRenovacion = montoRenovacion(
            'primerPago',
            datosNuevaPoliza.primerPago ?? (req.file ? 0 : polizaAntigua.primerPago)
        );
        const montoAbonoPdf = numeroPagosRenovacion > 1
            && primerPagoRenovacion > 0
            && primerPagoRenovacion < primaTotalRenovacion
            ? Number(((primaTotalRenovacion - primerPagoRenovacion) / (numeroPagosRenovacion - 1)).toFixed(2))
            : 0;
        const montoAbonoRenovacion = montoRenovacion(
            'montoAbono',
            req.file ? montoAbonoPdf : datosNuevaPoliza.montoAbono ?? polizaAntigua.montoAbono
        );
        datosNuevaPoliza.primaTotal = primaTotalRenovacion;
        datosNuevaPoliza.primaNeta = primaNetaRenovacion;
        datosNuevaPoliza.primerPago = primerPagoRenovacion;
        datosNuevaPoliza.montoAbono = montoAbonoRenovacion;

        const numeroBase = String(datosNuevaPoliza.numeroPoliza || '').trim();
        let numeroNuevo = numeroBase;
        let intentoNumero = 1;
        while (await Poliza.exists({ empresaId, numeroPoliza: numeroNuevo })) {
            const sufijo = intentoNumero === 1
                ? `-REN-${datosNuevaPoliza.fechas.inicio.getFullYear()}`
                : `-REN-${datosNuevaPoliza.fechas.inicio.getFullYear()}-${intentoNumero}`;
            numeroNuevo = `${numeroBase}${sufijo}`;
            intentoNumero++;
        }
        datosNuevaPoliza.numeroPoliza = numeroNuevo;

        // HISTORIAL: Crear nueva póliza con los mismos datos del cliente
        const nuevaPoliza = new Poliza({
            empresaId,
            asesorId: polizaAntigua.asesorId || asesorId,
            asesorNombre: asesorOriginal?.username
                || (polizaAntigua.asesorNombre && polizaAntigua.asesorNombre !== 'General'
                    ? polizaAntigua.asesorNombre
                    : req.body.asesorNombre || 'General'),
            clienteId: polizaAntigua.clienteId, // Mantener el mismo clienteId si existe
            flotillaId: polizaAntigua.flotillaId || null,
            driveFlotillaFolderId: polizaAntigua.driveFlotillaFolderId || null,
            polizaAnteriorId: polizaAntigua._id,
            ...datosNuevaPoliza,
            driveEmpresaFolderId: polizaAntigua.driveEmpresaFolderId,
            driveClienteFolderId: polizaAntigua.driveClienteFolderId,
            drivePolizaFolderId: undefined,
            driveSubcarpetas: {},
            documentosDrive: [],
            documentoDriveId: undefined,
            duracionMeses: duracionMesesNueva,
            estado: 'Activa',
            proximoPago: datosNuevaPoliza.proximoPago || datosNuevaPoliza.fechas?.inicio || new Date()
        });

        nuevaPoliza.recibos = regenerarRecibosPendientes({
            recibosActuales: [],
            primaTotal: nuevaPoliza.primaTotal,
            fechaInicio: nuevaPoliza.fechas.inicio,
            tipoPago: nuevaPoliza.tipoPago,
            duracionMeses: nuevaPoliza.duracionMeses,
            primerPago: nuevaPoliza.primerPago,
            montoAbono: nuevaPoliza.montoAbono,
            primaNeta: nuevaPoliza.primaNeta,
            recargos: nuevaPoliza.recargoPagoFraccionado,
            otrosServiciosContratados: nuevaPoliza.otrosServiciosContratados,
            gastosExpedicion: nuevaPoliza.gastosExpedicion,
            emisionEnPrimerPago: nuevaPoliza.emisionEnPrimerPago,
            recalcularPagoNeto: true,
            forzarRecalculo: true
        });
        if (req.body.montoPrimerReciboManual !== undefined
            && req.body.montoPrimerReciboManual !== null) {
            nuevaPoliza.recibos = reestructurarRecibosPorPrimerMonto(
                nuevaPoliza.recibos,
                nuevaPoliza.primaTotal,
                Number(req.body.montoPrimerReciboManual),
                {
                    primaNeta: nuevaPoliza.primaNeta,
                    otrosServiciosContratados: nuevaPoliza.otrosServiciosContratados,
                    gastosExpedicion: nuevaPoliza.gastosExpedicion,
                    recargos: nuevaPoliza.recargoPagoFraccionado,
                    montoAbono: nuevaPoliza.montoAbono,
                    primerPago: nuevaPoliza.primerPago,
                    emisionEnPrimerPago: nuevaPoliza.emisionEnPrimerPago,
                    recalcularPagoNeto: true
                }
            );
        }
        if (nuevaPoliza.primaTotal > 0) {
            const errorImportes = validarImportesRecibos(nuevaPoliza.recibos, nuevaPoliza.primaTotal);
            if (errorImportes) {
                throw Object.assign(new Error(errorImportes), { statusCode: 400 });
            }
        }
        const primerReciboPendiente = nuevaPoliza.recibos.find(
            recibo => recibo.estadoRecibo?.toLowerCase() === 'pendiente'
        );
        if (primerReciboPendiente) {
            nuevaPoliza.proximoPago = primerReciboPendiente.fechaVencimientoRecibo;
        }

        await nuevaPoliza.save();
        nuevaPolizaGuardada = true;

        let driveStatus = 'skipped';
        let driveError = null;
        let driveDetails = [];
        if (req.file) {
            try {
                const documentoGuardado = await guardarDocumentoPolizaDrive(nuevaPoliza, req.file, 'renovacion');
                driveStatus = documentoGuardado.status;
                driveDetails = documentoGuardado.driveDetails;
            } catch (error) {
                driveStatus = 'error';
                driveError = mensajeDriveSeguro(error);
            }
        } else {
            console.info('[Drive pólizas]', {
                event: 'skipped',
                tipo: 'renovacion',
                polizaId: String(nuevaPoliza._id),
                message: 'No se recibió PDF de renovación.'
            });
        }

        res.status(201).json({
            success: true,
            message: 'Renovación exitosa',
            driveStatus,
            driveDetails,
            ...(driveError ? { driveError } : {}),
            poliza: nuevaPoliza,
            polizaAntigua: {
                id: polizaAntigua._id,
                estado: polizaAntigua.estado,
                yaRenovada: polizaAntigua.yaRenovada
            },
            nuevaPoliza
        });
    } catch (error) {
        console.error('[renovarPoliza] Error:', error);

        if (polizaViejaParaRestaurar && !nuevaPolizaGuardada) {
            try {
                polizaViejaParaRestaurar.estado = estadoAnteriorPoliza;
                polizaViejaParaRestaurar.yaRenovada = yaRenovadaAnterior;
                await polizaViejaParaRestaurar.save();
            } catch (restoreError) {
                console.error('[renovarPoliza] No se pudo restaurar el estado anterior:', restoreError);
            }
        }

        // Manejo de error de llave duplicada
        if (error.code === 11000) {
            return res.status(400).json({
                error: 'Ya existe una póliza activa con este número en el sistema. Si la aseguradora mantuvo el mismo número para la renovación, por favor agrégale un sufijo (ej. -01) al número de póliza.'
            });
        }

        res.status(error.statusCode || 500).json({
            error: error.statusCode ? error.message : 'Error al renovar póliza',
            details: error.details || error.message
        });
    }
};

// ==========================================
// ASIGNAR ASESOR A PÓLIZA
// ==========================================
const asignarAsesor = async (req, res) => {
    try {
        const { id } = req.params;
        const { nuevoAsesorId } = req.body;
        const empresaId = req.user.empresaId;
        const userRole = req.user.role;

        // Verificar que sea admin
        if (userRole !== 'admin') {
            return res.status(403).json({ error: 'Solo administradores pueden reasignar asesores' });
        }

        // Verificar que el nuevo asesor exista y pertenezca a la empresa (asesor o admin)
        const nuevoAsesor = await Usuario.findOne({
            _id: nuevoAsesorId,
            empresaId,
            role: { $in: ['asesor', 'admin'] },
            isDeleted: false
        });
        if (!nuevoAsesor) {
            return res.status(404).json({ error: 'Asesor no encontrado o no pertenece a tu empresa' });
        }

        // Actualizar la póliza
        const poliza = await Poliza.findOneAndUpdate(
            { _id: id, empresaId, deletedAt: null },
            { asesorId: nuevoAsesorId },
            { new: true }
        );

        if (!poliza) {
            return res.status(404).json({ error: 'Póliza no encontrada' });
        }

        res.json({ message: 'Asesor reasignado correctamente', poliza });
    } catch (error) {
        console.error('[asignarAsesor] Error:', error);
        res.status(500).json({ error: 'Error al reasignar asesor', details: error.message });
    }
};

// ==========================================
// EXPORTAR REPORTE EXCEL (ACTUALIZADO CON ASESOR Y DESGLOSE DE PAGOS)
// ==========================================
const COLUMNAS_REPORTE_EMISIONES = [
    { header: 'MES', key: 'mes', width: 14 },
    { header: 'AÑO', key: 'anio', width: 10 },
    { header: 'N/R', key: 'nr', width: 8 },
    { header: 'AGENTE', key: 'agente', width: 22 },
    { header: 'VIG INICIAL', key: 'vigInicial', width: 15 },
    { header: 'VIG FINAL', key: 'vigFinal', width: 15 },
    { header: 'NOMBRE DEL CLIENTE', key: 'cliente', width: 28 },
    { header: 'RAMO', key: 'ramo', width: 18 },
    { header: 'DESCRIPCION', key: 'descripcion', width: 30 },
    { header: 'MODELO', key: 'modelo', width: 16 },
    { header: 'SERIE', key: 'serie', width: 22 },
    { header: 'POLIZA', key: 'poliza', width: 20 },
    { header: 'FORMA DE PAGO', key: 'formaPago', width: 18 },
    { header: 'ASEGURADORA', key: 'aseguradora', width: 22 },
    { header: 'P NETA', key: 'primaNeta', width: 15 },
    { header: 'P TOTAL', key: 'primaTotal', width: 15 },
    { header: 'ESTATUS', key: 'estatus', width: 18 },
    { header: 'COMISION', key: 'comision', width: 15 },
    { header: 'TEL CLIENTE', key: 'telefono', width: 18 },
    { header: 'CORREO', key: 'correo', width: 28 },
    { header: 'DIRIGIRSE A', key: 'dirigirseA', width: 22 },
    { header: 'TARJETA', key: 'tarjeta', width: 18 },
    { header: 'VIGENCIA', key: 'vigencia', width: 16 },
    { header: 'SEGURIDAD', key: 'seguridad', width: 18 }
];

function obtenerSolicitudReporte(req, res) {
    const tipoReporte = String(req.query.tipoReporte || 'cobranza').toLowerCase();
    if (!['cobranza', 'emisiones'].includes(tipoReporte)) {
        res.status(400).json({ error: 'El tipo de reporte seleccionado no es válido' });
        return null;
    }
    if (tipoReporte !== 'emisiones') {
        const mesSolicitado = req.query.mes;
        const estatusSolicitado = req.query.estatus || '';
        const estatusValidos = ['', 'pendiente', 'atrasado', 'pagado'];
        if (typeof estatusSolicitado !== 'string' || !estatusValidos.includes(estatusSolicitado)) {
            res.status(400).json({ error: 'El estatus seleccionado no es válido para el reporte de Cobranza' });
            return null;
        }
        if (mesSolicitado !== undefined && mesSolicitado !== '') {
            if (typeof mesSolicitado !== 'string' || !/^(?:[1-9]|1[0-2])$/.test(mesSolicitado)) {
                res.status(400).json({ error: 'El mes seleccionado no es válido para el reporte de Cobranza' });
                return null;
            }
            return { tipoReporte, filtroFechas: null, mes: Number(mesSolicitado), estatus: estatusSolicitado };
        }
        return { tipoReporte, filtroFechas: null, mes: null, estatus: estatusSolicitado };
    }

    const { fechaInicio, fechaFin } = req.query;
    const esFechaValida = valor => {
        if (typeof valor !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(valor)) return false;
        const fecha = new Date(`${valor}T00:00:00.000Z`);
        return !Number.isNaN(fecha.getTime()) && fecha.toISOString().slice(0, 10) === valor;
    };
    if (!esFechaValida(fechaInicio) || !esFechaValida(fechaFin) || fechaFin < fechaInicio) {
        res.status(400).json({ error: 'Selecciona un rango de fechas válido para el reporte de Emisiones' });
        return null;
    }

    const inicio = new Date(`${fechaInicio}T00:00:00.000Z`);
    const finExclusivo = new Date(`${fechaFin}T00:00:00.000Z`);
    finExclusivo.setUTCDate(finExclusivo.getUTCDate() + 1);
    return {
        tipoReporte,
        filtroFechas: { 'fechas.inicio': { $gte: inicio, $lt: finExclusivo } }
    };
}

function obtenerFilaReporteEmisiones(poliza) {
    const formatearFecha = fecha => {
        if (!fecha) return '';
        const date = new Date(fecha);
        if (Number.isNaN(date.getTime())) return '';
        return `${String(date.getUTCDate()).padStart(2, '0')}/${String(date.getUTCMonth() + 1).padStart(2, '0')}/${date.getUTCFullYear()}`;
    };
    const sinDato = valor => valor === null || valor === undefined ? '' : String(valor);

    const fechaInicio = poliza.fechas?.inicio ? new Date(poliza.fechas.inicio) : null;
    const fechaInicioValida = fechaInicio && !Number.isNaN(fechaInicio.getTime());
    const renovada = Boolean(poliza.polizaAnteriorId || poliza.renovaciones?.length);
    return {
        mes: fechaInicioValida
            ? new Intl.DateTimeFormat('es-MX', { month: 'long', timeZone: 'UTC' }).format(fechaInicio).toLocaleUpperCase('es-MX')
            : '',
        anio: fechaInicioValida ? fechaInicio.getUTCFullYear() : '',
        nr: renovada ? 'R' : 'N',
        agente: poliza.asesorId?.username || poliza.asesorNombre || '',
        vigInicial: formatearFecha(poliza.fechas?.inicio),
        vigFinal: formatearFecha(poliza.fechas?.vencimiento),
        cliente: sinDato(poliza.cliente),
        ramo: sinDato(poliza.tipoSeguro),
        descripcion: sinDato(poliza.descripcionVehiculo),
        modelo: sinDato(poliza.modelo || poliza.modeloVehiculo),
        serie: sinDato(poliza.numeroSerie),
        poliza: sinDato(poliza.numeroPoliza),
        formaPago: sinDato(poliza.tipoPago),
        aseguradora: sinDato(poliza.aseguradora),
        primaNeta: poliza.primaNeta ?? '',
        primaTotal: poliza.primaTotal ?? '',
        estatus: sinDato(poliza.estado),
        comision: poliza.comision ?? '',
        telefono: sinDato(poliza.clienteTelefono),
        correo: sinDato(poliza.clienteEmail),
        dirigirseA: sinDato(poliza.dirigirseA),
        tarjeta: sinDato(poliza.tarjeta),
        vigencia: sinDato(poliza.vigencia || (poliza.duracionMeses ? `${poliza.duracionMeses} meses` : '')),
        seguridad: sinDato(poliza.seguridad)
    };
}

async function exportarEmisionesPDF(polizas, res, rangoFechas) {
    const doc = new PDFDocument({ margin: 18, size: 'A3', layout: 'landscape', bufferPages: true });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=Reporte_Emisiones_${new Date().toISOString().split('T')[0]}.pdf`);
    doc.pipe(res);

    const filas = polizas.map(obtenerFilaReporteEmisiones);
    const encabezados = COLUMNAS_REPORTE_EMISIONES.map(columna => columna.header);
    const pesosAncho = [3, 2, 2, 4, 4, 4, 8, 4, 8, 4, 5, 5, 4, 5, 4, 4, 4, 4, 5, 6, 5, 4, 4, 4];
    const anchoTabla = doc.page.width - 36;
    const totalPeso = pesosAncho.reduce((total, peso) => total + peso, 0);
    const anchos = pesosAncho.map(peso => (anchoTabla * peso) / totalPeso);
    const alturaEncabezado = 32;
    const padding = 2;
    const dibujarEncabezados = y => {
        let x = 18;
        doc.font('Helvetica-Bold').fontSize(5.5);
        encabezados.forEach((encabezado, indice) => {
            doc.rect(x, y, anchos[indice], alturaEncabezado).fillAndStroke('#E9ECEF', '#B8B8B8');
            doc.fillColor('#111111').text(encabezado, x + padding, y + padding, {
                width: anchos[indice] - padding * 2,
                height: alturaEncabezado - padding * 2,
                align: 'center',
                valign: 'center'
            });
            x += anchos[indice];
        });
    };
    const dibujarTitulo = () => {
        doc.font('Helvetica-Bold').fontSize(14).fillColor('#111111')
            .text('Reporte de Emisiones', 18, 18, { width: anchoTabla, align: 'center' });
        doc.font('Helvetica').fontSize(8).fillColor('#444444')
            .text(`Vigencias con inicio entre ${rangoFechas.fechaInicio} y ${rangoFechas.fechaFin}`, 18, 36, {
                width: anchoTabla,
                align: 'center'
            });
    };

    dibujarTitulo();
    let y = 52;
    dibujarEncabezados(y);
    y += alturaEncabezado;
    for (const fila of filas) {
        const valores = COLUMNAS_REPORTE_EMISIONES.map(columna => {
            const valor = fila[columna.key];
            if (columna.key === 'anio' && typeof valor === 'number') return String(Math.trunc(valor));
            return typeof valor === 'number' ? valor.toFixed(2) : String(valor ?? '');
        });
        doc.font('Helvetica').fontSize(5.5);
        const alturas = valores.map((valor, indice) => doc.heightOfString(valor, {
            width: anchos[indice] - padding * 2,
            align: 'center'
        }));
        const altoFila = Math.max(16, ...alturas.map(altura => altura + padding * 2));
        if (y + altoFila > doc.page.height - 18) {
            doc.addPage({ size: 'A3', layout: 'landscape', margin: 18 });
            y = 18;
            dibujarEncabezados(y);
            y += alturaEncabezado;
        }
        let x = 18;
        valores.forEach((valor, indice) => {
            doc.rect(x, y, anchos[indice], altoFila).stroke('#D0D0D0');
            doc.fillColor('#111111').text(valor, x + padding, y + padding, {
                width: anchos[indice] - padding * 2,
                height: altoFila - padding * 2,
                align: 'center',
                valign: 'center'
            });
            x += anchos[indice];
        });
        y += altoFila;
    }
    doc.end();
}

const COLUMNAS_REPORTE_COBRANZA = [
    { header: 'MES', key: 'mes', width: 14 },
    { header: 'SOCIO (Asesor)', key: 'socio', width: 22 },
    { header: 'VIG INICIAL', key: 'vigInicial', width: 15 },
    { header: 'VIG FINAL', key: 'vigFinal', width: 15 },
    { header: 'NOMBRE DEL CLIENTE', key: 'cliente', width: 28 },
    { header: 'RECIBO', key: 'recibo', width: 12 },
    { header: 'FECHA LIMITE DE PAGO', key: 'fechaLimite', width: 22 },
    { header: 'MES DE PAGO', key: 'mesPago', width: 16 },
    { header: 'AÑO', key: 'anio', width: 10 },
    { header: 'POLIZA', key: 'poliza', width: 20 },
    { header: 'FORMA DE PAGO', key: 'formaPago', width: 18 },
    { header: 'ASEGURADORA', key: 'aseguradora', width: 20 },
    { header: 'P NETA', key: 'primaNeta', width: 15 },
    { header: 'P TOTAL', key: 'primaTotal', width: 15 },
    { header: 'ESTATUS', key: 'estatus', width: 18 },
    { header: 'COMISION', key: 'comision', width: 15 }
];

function esPolizaCancelada(poliza) {
    return [poliza.estado, poliza.estatusPoliza].some(estado =>
        typeof estado === 'string' && /^\s*cancelad[oa]\s*$/i.test(estado)
    );
}

function obtenerFilasReporteCobranza(polizas, mes = null, opciones = {}) {
    const incluirPagados = opciones.incluirPagados === true;
    const incluirCancelados = opciones.incluirCancelados === true;
    const anioActual = new Date().getFullYear();
    const inicioMesUTC = mes ? Date.UTC(anioActual, mes - 1, 1) : null;
    const inicioMesSiguienteUTC = mes ? Date.UTC(anioActual, mes, 1) : null;
    const fechaReporte = fecha => {
        if (!fecha) return null;
        const valor = new Date(fecha);
        return Number.isNaN(valor.getTime()) ? null : valor;
    };
    const formatearFecha = fecha => {
        const valor = fechaReporte(fecha);
        return valor
            ? `${String(valor.getUTCDate()).padStart(2, '0')}/${String(valor.getUTCMonth() + 1).padStart(2, '0')}/${valor.getUTCFullYear()}`
            : '';
    };
    const obtenerMes = fecha => {
        const valor = fechaReporte(fecha);
        return valor
            ? new Intl.DateTimeFormat('es-MX', { month: 'long', timeZone: 'UTC' }).format(valor).toLocaleUpperCase('es-MX')
            : '';
    };
    const numeroPagosPorTipo = { mensual: 12, trimestral: 4, semestral: 2, anual: 1 };
    const hoy = new Date();
    hoy.setHours(0, 0, 0, 0);
    const filas = [];

    polizas.filter(poliza => !esPolizaCancelada(poliza)).forEach(poliza => {
        const numPagos = numeroPagosPorTipo[poliza.tipoPago] || 1;
        const recibos = poliza.recibos || [];
        const fechasEsperadas = [];
        const fechaInicio = fechaReporte(poliza.fechas?.inicio);
        if (fechaInicio) {
            for (let indice = 0; indice < numPagos; indice++) {
                const fecha = new Date(fechaInicio);
                const mesesPorPago = { mensual: 1, trimestral: 3, semestral: 6 };
                if (mesesPorPago[poliza.tipoPago]) {
                    fecha.setMonth(fechaInicio.getMonth() + indice * mesesPorPago[poliza.tipoPago]);
                } else if (poliza.tipoPago === 'anual') {
                    fecha.setFullYear(fechaInicio.getFullYear() + indice);
                }
                fechasEsperadas.push(fecha);
            }
        }

        const pagos = recibos.length
            ? recibos.map((recibo, indice) => ({
                indice,
                fecha: recibo.fechaVencimientoRecibo || recibo.fechaVencimiento || fechasEsperadas[indice],
                fechaFinGraciaRecibo: obtenerFechaFinGraciaRecibo(recibo),
                monto: obtenerMontoRealRecibo(recibo),
                estado: recibo.liquidadoConAjuste === true
                    ? 'pagado'
                    : String(recibo.estadoRecibo || recibo.estado || '').toLowerCase(),
                fechaPago: recibo.fechaPago || null,
                numeroRecibo: recibo.numeroRecibo || '',
                esReciboPersistido: true
            }))
            : Array.from({ length: numPagos }, (_, indice) => {
                const pagoRegistrado = poliza.pagos?.[indice];
                const fecha = fechasEsperadas[indice];
                const estadoRegistrado = String(pagoRegistrado?.estado || '').toLowerCase();
                let estado = estadoRegistrado;
                if (!estado) {
                    const fechaLimpia = fecha ? new Date(fecha) : null;
                    if (fechaLimpia) fechaLimpia.setHours(0, 0, 0, 0);
                    estado = fechaLimpia && fechaLimpia < hoy ? 'atrasado' : 'pendiente';
                }
                const montoConfigurado = indice === 0
                    ? (Number(poliza.primerPago) || (numPagos === 1 ? Number(poliza.primaTotal) || 0 : 0))
                    : Number(poliza.montoAbono) || 0;
                return {
                    indice,
                    fecha,
                    fechaFinGraciaRecibo: obtenerFechaFinGraciaRecibo(
                        { estadoRecibo: estado, fechaVencimientoRecibo: fecha },
                        fecha
                    ),
                    monto: Number(pagoRegistrado?.monto ?? montoConfigurado) || 0,
                    estado,
                    fechaPago: pagoRegistrado?.fechaPago || null,
                    numeroRecibo: '',
                    esReciboPersistido: false
                };
            });

        pagos.forEach(pago => {
            if (pago.estado === 'cancelado' && !incluirCancelados) return;
            if (pago.estado === 'pagado' && !incluirPagados) return;
            const fechaLimite = fechaReporte(pago.fecha);
            if (mes && (
                !fechaLimite
                || fechaLimite.getTime() < inicioMesUTC
                || fechaLimite.getTime() >= inicioMesSiguienteUTC
            )) return;
            const estadoRecibo = ['pendiente', 'atrasado'].includes(pago.estado)
                ? pago.estado
                : pago.estado === 'pagado' || pago.estado === 'cancelado'
                    ? pago.estado
                    : 'pendiente';
            filas.push({
                mes: obtenerMes(pago.fecha),
                socio: poliza.asesorId?.username || poliza.asesorNombre || 'General',
                vigInicial: formatearFecha(poliza.fechas?.inicio),
                vigFinal: formatearFecha(poliza.fechas?.vencimiento),
                cliente: poliza.cliente || '',
                recibo: `${pago.indice + 1}/${pagos.length}`,
                fechaLimite: formatearFecha(pago.fecha),
                mesPago: obtenerMes(pago.fecha),
                anio: fechaLimite ? fechaLimite.getUTCFullYear() : '',
                poliza: poliza.numeroPoliza || '',
                formaPago: poliza.tipoPago || '',
                aseguradora: poliza.aseguradora || '',
                primaNeta: calcularPagoNeto(poliza.primaNeta, pagos.length, pago.indice, {
                    otrosServiciosContratados: poliza.otrosServiciosContratados,
                    primaTotal: poliza.primaTotal,
                    gastosExpedicion: poliza.gastosExpedicion,
                    montoAbono: poliza.montoAbono,
                    primerPago: poliza.primerPago,
                    emisionEnPrimerPago: poliza.emisionEnPrimerPago
                }),
                primaTotal: pago.monto,
                estatus: estadoRecibo === 'pagado'
                    ? 'Pagado'
                    : estadoRecibo === 'atrasado'
                        ? 'Atrasado'
                        : 'Pendiente',
                comision: poliza.comision ?? '',
                idPoliza: String(poliza._id),
                indiceRecibo: pago.indice,
                numeroReciboOriginal: pago.numeroRecibo,
                esReciboPersistido: pago.esReciboPersistido,
                estadoRecibo,
                fechaVencimientoOriginal: fechaLimite,
                fechaFinGraciaRecibo: ['pendiente', 'atrasado'].includes(estadoRecibo)
                    ? pago.fechaFinGraciaRecibo
                    : null,
                fechaPagoOriginal: pago.fechaPago
            });
        });
    });
    return filas;
}

function excluirPolizasCanceladas(filtro) {
    filtro.$nor = [
        { estado: /^\s*cancelad[oa]\s*$/i },
        { estatusPoliza: /^\s*cancelad[oa]\s*$/i }
    ];
    return filtro;
}

const obtenerReporteCobranza = async (req, res) => {
    try {
        const empresaId = req.user?.empresaId || req.tenantFilter?.empresaId;
        const userId = req.user?._id || req.user?.id;
        if (!empresaId || !userId) {
            return res.status(403).json({ success: false, error: 'No se pudo determinar la empresa o el usuario.' });
        }

        const solicitudReporte = obtenerSolicitudReporte({
            query: { ...req.query, tipoReporte: 'cobranza' }
        }, res);
        if (!solicitudReporte) return;

        const filtro = excluirPolizasCanceladas({ empresaId, deletedAt: null });
        if (req.user.role !== 'admin') {
            filtro.asesorId = userId;
        } else if (req.query.asesorId && req.query.asesorId !== 'todos') {
            if (!mongoose.Types.ObjectId.isValid(req.query.asesorId)) {
                return res.status(400).json({ success: false, error: 'El asesor seleccionado no es válido.' });
            }
            const asesor = await Usuario.findOne({ _id: req.query.asesorId, empresaId }).select('_id').lean();
            if (!asesor) {
                return res.status(404).json({ success: false, error: 'Asesor no encontrado en esta empresa.' });
            }
            filtro.asesorId = asesor._id;
        }

        const polizas = await Poliza.find(filtro)
            .populate('asesorId', 'username')
            .sort({ createdAt: -1 })
            .lean();
        const filas = obtenerFilasReporteCobranza(polizas, solicitudReporte.mes, { incluirPagados: true });
        return res.json({ success: true, filas });
    } catch (error) {
        console.error('[obtenerReporteCobranza] Error:', error);
        return res.status(500).json({ success: false, error: 'Error al cargar el reporte de Cobranza.' });
    }
};

const actualizarDatosPagoRecibo = async (req, res) => {
    try {
        const empresaId = req.user?.empresaId || req.tenantFilter?.empresaId;
        const userId = req.user?._id || req.user?.id;
        const { id, reciboIndex } = req.params;
        const indiceRecibo = Number(reciboIndex);
        const tipoCobranza = String(req.body?.tipoCobranza || 'recibo');
        const camposPermitidos = ['referenciaPago', 'convenio', 'cuentaPago'];
        const datos = {};

        if (!empresaId || !userId) {
            return res.status(403).json({ success: false, error: 'No se pudo determinar la empresa o el usuario.' });
        }
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, error: 'La póliza indicada no es válida.' });
        }
        if (!/^\d+$/.test(reciboIndex) || !Number.isSafeInteger(indiceRecibo)) {
            return res.status(400).json({ success: false, error: 'El número de recibo no es válido.' });
        }
        if (!['recibo', 'endosoLegacy'].includes(tipoCobranza)) {
            return res.status(400).json({ success: false, error: 'Este tipo de cobranza no admite datos de referencia.' });
        }
        for (const campo of camposPermitidos) {
            if (!Object.prototype.hasOwnProperty.call(req.body || {}, campo)) continue;
            if (typeof req.body[campo] !== 'string' || req.body[campo].trim().length > 250) {
                return res.status(400).json({ success: false, error: `El campo ${campo} debe ser texto de hasta 250 caracteres.` });
            }
            datos[campo] = req.body[campo].trim();
        }
        if (Object.keys(datos).length === 0) {
            return res.status(400).json({ success: false, error: 'No se recibieron datos de referencia para actualizar.' });
        }

        const filtro = { _id: id, empresaId, deletedAt: null };
        if (req.user.role !== 'admin') filtro.asesorId = userId;
        const poliza = await Poliza.findOne(excluirPolizasCanceladas(filtro));
        if (!poliza) {
            return res.status(404).json({ success: false, error: 'Póliza no encontrada.' });
        }
        const recibo = poliza.recibos?.[indiceRecibo];
        if (!recibo) {
            return res.status(404).json({ success: false, error: 'Recibo no encontrado.' });
        }

        Object.assign(recibo, datos);
        await poliza.save();
        return res.json({
            success: true,
            reciboIndex: indiceRecibo,
            referenciaPago: recibo.referenciaPago || '',
            convenio: recibo.convenio || '',
            cuentaPago: recibo.cuentaPago || ''
        });
    } catch (error) {
        console.error('[actualizarDatosPagoRecibo] Error:', error);
        return res.status(500).json({ success: false, error: 'Error al actualizar los datos de pago del recibo.' });
    }
};

const guardarNotaCobranza = async (req, res) => {
    try {
        const empresaId = req.user?.empresaId || req.tenantFilter?.empresaId;
        const userId = req.user?._id || req.user?.id;
        const { id, reciboIndex } = req.params;
        const indiceRecibo = Number(reciboIndex);
        const comentarioCobranza = req.body?.comentarioCobranza;

        if (!empresaId || !userId) {
            return res.status(403).json({ success: false, error: 'No se pudo determinar la empresa o el usuario.' });
        }
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, error: 'La póliza indicada no es válida.' });
        }
        if (!/^\d+$/.test(reciboIndex) || !Number.isSafeInteger(indiceRecibo)) {
            return res.status(400).json({ success: false, error: 'El número de recibo no es válido.' });
        }
        if (typeof comentarioCobranza !== 'string' || comentarioCobranza.trim().length === 0) {
            return res.status(400).json({ success: false, error: 'El comentario de cobranza es obligatorio.' });
        }
        if (comentarioCobranza.trim().length > 10000) {
            return res.status(400).json({ success: false, error: 'El historial de cobranza no puede exceder 10000 caracteres.' });
        }

        const filtro = { _id: id, empresaId, deletedAt: null };
        if (req.user.role !== 'admin') filtro.asesorId = userId;
        const poliza = await Poliza.findOne(excluirPolizasCanceladas(filtro));
        if (!poliza) {
            return res.status(404).json({ success: false, error: 'Póliza no encontrada.' });
        }

        const recibo = poliza.recibos?.[indiceRecibo];
        if (!recibo) {
            return res.status(404).json({ success: false, error: 'Recibo no encontrado.' });
        }

        recibo.comentarioCobranza = comentarioCobranza.trim();
        recibo.gestorCobranza = userId;
        await poliza.save();

        return res.json({
            success: true,
            comentarioCobranza: recibo.comentarioCobranza,
            reciboIndex: indiceRecibo
        });
    } catch (error) {
        console.error('[guardarNotaCobranza] Error:', error);
        return res.status(500).json({ success: false, error: 'Error al guardar la nota de cobranza.' });
    }
};

const registrarEventoWhatsAppCobranza = async (req, res) => {
    try {
        const empresaId = req.user?.empresaId || req.tenantFilter?.empresaId;
        const userId = req.user?._id || req.user?.id;
        const { id, reciboIndex } = req.params;
        const indiceRecibo = Number(reciboIndex);
        const accion = String(req.body?.accion || '');
        const messageId = String(req.body?.messageIdEnviado || '');
        const tipoCobranza = String(req.body?.tipoCobranza || 'recibo');

        if (!empresaId || !userId) {
            return res.status(403).json({ success: false, error: 'No se pudo determinar la empresa o el usuario.' });
        }
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, error: 'La póliza indicada no es válida.' });
        }
        if (!/^\d+$/.test(reciboIndex) || !Number.isSafeInteger(indiceRecibo)) {
            return res.status(400).json({ success: false, error: 'El número de recibo no es válido.' });
        }
        if (!['abierta', 'confirmada', 'enviada'].includes(accion) || !['recibo', 'endoso', 'endosoLegacy'].includes(tipoCobranza)) {
            return res.status(400).json({ success: false, error: 'La acción o el tipo de recibo no es válido.' });
        }

        const filtro = { _id: id, empresaId, deletedAt: null };
        if (req.user.role !== 'admin') filtro.asesorId = userId;
        const poliza = await Poliza.findOne(filtro);
        if (!poliza) {
            return res.status(404).json({ success: false, error: 'Póliza no encontrada.' });
        }
        if (['cancelada', 'renovada'].includes(String(poliza.estado || '').toLowerCase())) {
            return res.status(409).json({ success: false, error: 'No se puede registrar un recordatorio para esta póliza.' });
        }

        const recibos = tipoCobranza === 'endoso' ? poliza.endosos : poliza.recibos;
        const recibo = recibos?.[indiceRecibo];
        if (!recibo) {
            return res.status(404).json({ success: false, error: 'Recibo no encontrado.' });
        }
        if (accion === 'enviada') {
            if (!messageId) {
                return res.status(400).json({ success: false, error: 'Falta el identificador del mensaje enviado.' });
            }
            const WhatsappMensaje = require('../models/WhatsappMensaje');
            const mensajeEnviado = await WhatsappMensaje.exists({
                messageId,
                polizaId: poliza._id,
                direccion: 'saliente'
            });
            if (!mensajeEnviado) {
                return res.status(409).json({ success: false, error: 'No se encontró el mensaje enviado asociado a esta póliza.' });
            }
        }

        const textoAbierto = 'Plantilla de WhatsApp abierta';
        const textoConfirmado = 'Recordatorio enviado por WhatsApp';
        if (accion === 'confirmada') {
            const eventos = recibo.historialComentarios || [];
            const fechaUltimaApertura = eventos
                .filter(evento => evento.texto === textoAbierto)
                .reduce((fecha, evento) => Math.max(fecha, new Date(evento.fecha || 0).getTime()), 0);
            const fechaUltimaConfirmacion = eventos
                .filter(evento => evento.texto === textoConfirmado)
                .reduce((fecha, evento) => Math.max(fecha, new Date(evento.fecha || 0).getTime()), 0);
            if (!fechaUltimaApertura || fechaUltimaConfirmacion >= fechaUltimaApertura) {
                return res.status(409).json({ success: false, error: 'No hay una apertura pendiente de confirmar.' });
            }
        }

        const evento = {
            texto: accion === 'abierta' ? textoAbierto : textoConfirmado,
            fecha: new Date(),
            gestor: userId,
            tipo: 'recordatorio'
        };
        if (!Array.isArray(recibo.historialComentarios)) recibo.historialComentarios = [];
        if (!Array.isArray(poliza.historialComentarios)) poliza.historialComentarios = [];
        recibo.historialComentarios.push(evento);
        poliza.historialComentarios.push(evento);
        await poliza.save();

        return res.json({
            success: true,
            accion,
            evento: {
                texto: evento.texto,
                fecha: evento.fecha
            }
        });
    } catch (error) {
        console.error('[registrarEventoWhatsAppCobranza] Error:', error);
        return res.status(500).json({ success: false, error: 'No se pudo guardar el evento de WhatsApp.' });
    }
};

const actualizarEstatusReciboReporte = async (req, res) => {
    try {
        const empresaId = req.user?.empresaId || req.tenantFilter?.empresaId;
        const userId = req.user?._id || req.user?.id;
        const indiceRecibo = Number(req.params.reciboIndex);
        const estadosPermitidos = ['pendiente', 'atrasado', 'pagado'];
        const estadoRecibo = String(req.body?.estadoRecibo || '').toLowerCase();
        if (!empresaId || !userId) {
            return res.status(403).json({ success: false, error: 'No se pudo determinar la empresa o el usuario.' });
        }
        if (!/^\d+$/.test(req.params.reciboIndex) || !Number.isSafeInteger(indiceRecibo)) {
            return res.status(400).json({ success: false, error: 'El número de recibo no es válido.' });
        }
        if (!estadosPermitidos.includes(estadoRecibo)) {
            return res.status(400).json({ success: false, error: 'El estatus del recibo no es válido.' });
        }

        const filtro = { _id: req.params.id, empresaId, deletedAt: null };
        if (req.user.role !== 'admin') filtro.asesorId = userId;
        const poliza = await Poliza.findOne(excluirPolizasCanceladas(filtro));
        if (!poliza) {
            return res.status(404).json({ success: false, error: 'Póliza no encontrada.' });
        }

        if (!poliza.recibos?.length) {
            const filasLegadas = obtenerFilasReporteCobranza([poliza.toObject()], null, {
                incluirPagados: true,
                incluirCancelados: true
            });
            poliza.recibos = filasLegadas.map(fila => ({
                numeroRecibo: fila.numeroReciboOriginal || String(fila.indiceRecibo + 1),
                periodoCobertura: `${fila.indiceRecibo + 1}/${filasLegadas.length}`,
                montoRecibo: Number(fila.primaTotal) || 0,
                fechaVencimientoRecibo: fila.fechaVencimientoOriginal || poliza.fechas?.inicio,
                fechaPago: fila.fechaPagoOriginal || null,
                estadoRecibo: fila.estadoRecibo
            }));
        }

        const recibo = poliza.recibos[indiceRecibo];
        if (!recibo) {
            return res.status(404).json({ success: false, error: 'Recibo no encontrado.' });
        }

        recibo.estadoRecibo = estadoRecibo;
        recibo.fechaPago = estadoRecibo === 'pagado' ? recibo.fechaPago || new Date() : null;
        recibo.metodoPago = estadoRecibo === 'pagado' ? recibo.metodoPago || 'manual' : null;

        let pagoVinculado = poliza.pagos.find(pago =>
            pago.reciboId && String(pago.reciboId) === String(recibo._id)
        );
        if (pagoVinculado) {
            pagoVinculado.reciboId = recibo._id;
            pagoVinculado.estado = estadoRecibo;
            pagoVinculado.fechaPago = estadoRecibo === 'pagado' ? recibo.fechaPago : undefined;
            pagoVinculado.metodoPago = estadoRecibo === 'pagado' ? recibo.metodoPago : null;
        } else if (estadoRecibo === 'pagado') {
            poliza.pagos.push({
                reciboId: recibo._id,
                monto: Number(recibo.montoRecibo) || 0,
                fechaPago: recibo.fechaPago,
                metodoPago: recibo.metodoPago,
                estado: 'pagado'
            });
        }

        const recibosPendientes = poliza.recibos.filter(item =>
            ['pendiente', 'atrasado'].includes(String(item.estadoRecibo || item.estado || '').toLowerCase())
        );
        const saldoRestante = recibosPendientes.reduce((total, item) => total + (Number(item.montoRecibo) || 0), 0);
        poliza.saldoRestante = saldoRestante;
        const recibosActivos = poliza.recibos.filter(item =>
            String(item.estadoRecibo || item.estado || '').toLowerCase() !== 'cancelado'
        );
        poliza.estadoPago = recibosActivos.length > 0
            && recibosActivos.every(item => String(item.estadoRecibo || item.estado || '').toLowerCase() === 'pagado')
            ? 'pagado_completo'
            : poliza.recibos.some(item => String(item.estadoRecibo || '').toLowerCase() === 'pagado')
                ? 'al_corriente'
                : 'pendiente';
        poliza.proximoPago = recibosPendientes
            .map(item => item.fechaVencimientoRecibo || item.fechaVencimiento)
            .filter(Boolean)
            .sort((a, b) => new Date(a) - new Date(b))[0] || null;

        await poliza.save();
        return res.json({ success: true, estadoRecibo, saldoRestante, estadoPago: poliza.estadoPago });
    } catch (error) {
        console.error('[actualizarEstatusReciboReporte] Error:', error);
        return res.status(500).json({ success: false, error: 'Error al actualizar el estatus del recibo.' });
    }
};

async function exportarCobranzaPDF(filas, res) {
    const doc = new PDFDocument({ margin: 18, size: 'A3', layout: 'landscape', bufferPages: true });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=Reporte_Cobranza_${new Date().toISOString().split('T')[0]}.pdf`);
    doc.pipe(res);

    const encabezados = COLUMNAS_REPORTE_COBRANZA.map(columna => columna.header);
    const pesosAncho = [3, 5, 4, 4, 7, 3, 5, 4, 2, 5, 4, 5, 3, 3, 3, 3];
    const anchoTabla = doc.page.width - 36;
    const totalPeso = pesosAncho.reduce((total, peso) => total + peso, 0);
    const anchos = pesosAncho.map(peso => (anchoTabla * peso) / totalPeso);
    const alturaEncabezado = 32;
    const padding = 2;
    const dibujarEncabezados = y => {
        let x = 18;
        doc.font('Helvetica-Bold').fontSize(6);
        encabezados.forEach((encabezado, indice) => {
            doc.rect(x, y, anchos[indice], alturaEncabezado).fillAndStroke('#E9ECEF', '#B8B8B8');
            doc.fillColor('#111111').text(encabezado, x + padding, y + padding, {
                width: anchos[indice] - padding * 2,
                height: alturaEncabezado - padding * 2,
                align: 'center',
                valign: 'center'
            });
            x += anchos[indice];
        });
    };

    doc.font('Helvetica-Bold').fontSize(14).fillColor('#111111')
        .text('Reporte de Cobranza', 18, 18, { width: anchoTabla, align: 'center' });
    let y = 42;
    dibujarEncabezados(y);
    y += alturaEncabezado;
    filas.forEach(fila => {
        const valores = COLUMNAS_REPORTE_COBRANZA.map(columna => {
            const valor = fila[columna.key];
            return typeof valor === 'number' ? valor.toFixed(2) : String(valor ?? '');
        });
        doc.font('Helvetica').fontSize(6);
        const alturas = valores.map((valor, indice) => doc.heightOfString(valor, {
            width: anchos[indice] - padding * 2,
            align: 'center'
        }));
        const altoFila = Math.max(16, ...alturas.map(altura => altura + padding * 2));
        if (y + altoFila > doc.page.height - 18) {
            doc.addPage({ size: 'A3', layout: 'landscape', margin: 18 });
            y = 18;
            dibujarEncabezados(y);
            y += alturaEncabezado;
        }
        let x = 18;
        valores.forEach((valor, indice) => {
            doc.rect(x, y, anchos[indice], altoFila).stroke('#D0D0D0');
            doc.fillColor('#111111').text(valor, x + padding, y + padding, {
                width: anchos[indice] - padding * 2,
                height: altoFila - padding * 2,
                align: 'center',
                valign: 'center'
            });
            x += anchos[indice];
        });
        y += altoFila;
    });
    doc.end();
}

const exportarReporteExcel = async (req, res) => {
    try {
        const empresaId = req.user.empresaId;
        const userRole = req.user.role;
        const userId = req.user._id || req.user.id;
        const solicitudReporte = obtenerSolicitudReporte(req, res);
        if (!solicitudReporte) return;

        // Construir filtro
        let filtro = { empresaId, deletedAt: null };
        if (solicitudReporte.tipoReporte === 'cobranza') {
            filtro = excluirPolizasCanceladas(filtro);
        }
        if (solicitudReporte.filtroFechas) Object.assign(filtro, solicitudReporte.filtroFechas);
        if (userRole !== 'admin') {
            filtro.asesorId = userId;
        }

        let asesorExportado = null;
        const asesorIdSolicitado = userRole === 'admin' ? req.query.asesorId : String(userId || '');
        if (asesorIdSolicitado && asesorIdSolicitado !== 'todos') {
            if (!mongoose.Types.ObjectId.isValid(asesorIdSolicitado)) {
                return res.status(400).json({ error: 'El asesor seleccionado no es válido' });
            }
            asesorExportado = await Usuario.findOne({ _id: asesorIdSolicitado, empresaId }).select('username').lean();
            if (!asesorExportado) {
                return res.status(404).json({ error: 'Asesor no encontrado en esta empresa' });
            }
            filtro.asesorId = asesorExportado._id;
        }

        // AGREGADO: .populate('asesorId', 'username') para traer el nombre del asesor
        const polizas = await Poliza.find(filtro)
            .populate('asesorId', 'username')
            .sort({ createdAt: -1 })
            .lean();

        if (solicitudReporte.tipoReporte === 'emisiones') {
            polizas.sort((a, b) => new Date(a.fechas.inicio) - new Date(b.fechas.inicio));
            const workbookEmisiones = new ExcelJS.Workbook();
            const worksheetEmisiones = workbookEmisiones.addWorksheet('Emisiones');
            worksheetEmisiones.columns = COLUMNAS_REPORTE_EMISIONES;
            polizas.forEach(poliza => {
                worksheetEmisiones.addRow(obtenerFilaReporteEmisiones(poliza));
            });
            worksheetEmisiones.views = [{ state: 'frozen', ySplit: 1 }];
            worksheetEmisiones.autoFilter = `A1:X${Math.max(1, worksheetEmisiones.rowCount)}`;
            worksheetEmisiones.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
            worksheetEmisiones.getRow(1).fill = {
                type: 'pattern',
                pattern: 'solid',
                fgColor: { argb: 'FF365F91' }
            };
            worksheetEmisiones.getRow(1).alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
            worksheetEmisiones.getRow(1).height = 30;

            const sufijoAsesorEmisiones = asesorExportado
                ? `_Asesor_${String(asesorExportado.username || 'asesor').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_|_$/g, '')}`
                : '';
            res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
            res.setHeader('Content-Disposition', `attachment; filename=Reporte_Emisiones${sufijoAsesorEmisiones}_${new Date().toISOString().split('T')[0]}.xlsx`);
            await workbookEmisiones.xlsx.write(res);
            return res.end();
        }

        const filasCobranza = obtenerFilasReporteCobranza(polizas, solicitudReporte.mes, { incluirPagados: true })
            .filter(fila => !solicitudReporte.estatus || fila.estadoRecibo === solicitudReporte.estatus);
        const workbookCobranza = new ExcelJS.Workbook();
        const worksheetCobranza = workbookCobranza.addWorksheet('Cobranza');
        worksheetCobranza.columns = COLUMNAS_REPORTE_COBRANZA;
        worksheetCobranza.addRows(filasCobranza);
        worksheetCobranza.views = [{ state: 'frozen', ySplit: 1 }];
        worksheetCobranza.autoFilter = `A1:P${Math.max(1, worksheetCobranza.rowCount)}`;
        worksheetCobranza.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
        worksheetCobranza.getRow(1).fill = {
            type: 'pattern',
            pattern: 'solid',
            fgColor: { argb: 'FF365F91' }
        };
        worksheetCobranza.getRow(1).alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
        worksheetCobranza.getRow(1).height = 30;

        const sufijoAsesorCobranza = asesorExportado
            ? `_Asesor_${String(asesorExportado.username || 'asesor').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_|_$/g, '')}`
            : '';
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename=Reporte_Cobranza${sufijoAsesorCobranza}_${new Date().toISOString().split('T')[0]}.xlsx`);
        await workbookCobranza.xlsx.write(res);
        return res.end();

        // Crear workbook
        const workbook = new ExcelJS.Workbook();
        const worksheet = workbook.addWorksheet('Pólizas');

        worksheet.columns = [
            { header: 'MES', key: 'mes', width: 14 },
            { header: 'SOCIO (Asesor)', key: 'socio', width: 22 },
            { header: 'VIG INICIAL', key: 'vigInicial', width: 15 },
            { header: 'VIG FINAL', key: 'vigFinal', width: 15 },
            { header: 'NOMBRE DEL CLIENTE', key: 'cliente', width: 28 },
            { header: 'RECIBO (No.)', key: 'recibo', width: 16 },
            { header: 'FECHA LIMITE DE PAGO', key: 'fechaLimite', width: 22 },
            { header: 'MES DE PAGO', key: 'mesPago', width: 16 },
            { header: 'AÑO', key: 'anio', width: 10 },
            { header: 'POLIZA', key: 'poliza', width: 20 },
            { header: 'FORMA DE PAGO', key: 'formaPago', width: 18 },
            { header: 'ASEGURADORA', key: 'aseguradora', width: 20 },
            { header: 'P NETA', key: 'primaNeta', width: 15 },
            { header: 'P TOTAL', key: 'primaTotal', width: 15 },
            { header: 'ESTATUS', key: 'estatus', width: 14 },
            { header: 'COMISION', key: 'comision', width: 15 }
        ];

        // Función para calcular número de pagos según tipo
        const getNumeroPagos = (tipoPago) => {
            switch (tipoPago) {
                case 'mensual': return 12;
                case 'trimestral': return 4;
                case 'semestral': return 2;
                case 'anual': return 1;
                default: return 1;
            }
        };

        // Función para calcular fechas de pagos esperados
        const calcularFechasPagos = (fechaInicio, tipoPago, numPagos) => {
            const fechas = [];
            const inicio = new Date(fechaInicio);
            
            for (let i = 0; i < numPagos; i++) {
                const fechaPago = new Date(inicio);
                switch (tipoPago) {
                    case 'mensual':
                        fechaPago.setMonth(inicio.getMonth() + i);
                        break;
                    case 'trimestral':
                        fechaPago.setMonth(inicio.getMonth() + (i * 3));
                        break;
                    case 'semestral':
                        fechaPago.setMonth(inicio.getMonth() + (i * 6));
                        break;
                    case 'anual':
                        fechaPago.setFullYear(inicio.getFullYear() + i);
                        break;
                }
                fechas.push(fechaPago);
            }
            return fechas;
        };

        // Función para verificar estado de un pago específico
        const getEstadoPago = (poliza, indexPago, fechaEsperada) => {
            if (!poliza.pagos || poliza.pagos.length === 0) {
                return 'Pendiente';
            }
            
            // Buscar si existe un pago registrado para este índice
            const pagoRegistrado = poliza.pagos[indexPago];
            if (pagoRegistrado) {
                return pagoRegistrado.estado === 'pagado' ? 'Pagado' : 'Pendiente';
            }
            
            // Verificar si la fecha esperada ya pasó
            const hoy = new Date();
            hoy.setHours(0, 0, 0, 0);
            const fechaEsperadaClean = new Date(fechaEsperada);
            fechaEsperadaClean.setHours(0, 0, 0, 0);
            
            if (fechaEsperadaClean < hoy) {
                return 'Atrasado';
            }
            
            return 'Pendiente';
        };

        const formatearFechaReporte = fecha => fecha ? new Date(fecha).toLocaleDateString('es-MX') : '';
        const obtenerMesReporte = fecha => fecha
            ? new Date(fecha).toLocaleDateString('es-MX', { month: 'long' }).toLocaleUpperCase('es-MX')
            : '';

        // Una fila por recibo: P TOTAL es el importe a cobrar y P NETA su base de comisión.
        polizas.forEach(poliza => {
            const numPagos = getNumeroPagos(poliza.tipoPago);
            const fechasPagos = calcularFechasPagos(poliza.fechas?.inicio, poliza.tipoPago, numPagos);
            const recibos = poliza.recibos || [];
            const pagosExportar = recibos.length
                ? recibos.map((recibo, index) => ({
                    numeroPago: recibo.numeroRecibo || index + 1,
                    fechaEsperada: recibo.fechaVencimientoRecibo || recibo.fechaVencimiento,
                    montoPago: obtenerMontoRealRecibo(recibo),
                    estadoPago: recibo.liquidadoConAjuste === true
                        || String(recibo.estadoRecibo || recibo.estado || '').toLowerCase() === 'pagado'
                        ? 'Pagado'
                        : String(recibo.estadoRecibo || recibo.estado || '').toLowerCase() === 'atrasado'
                            ? 'Atrasado'
                            : 'Pendiente'
                }))
                : Array.from({ length: numPagos }, (_, index) => {
                    const pagoRegistrado = poliza.pagos?.[index];
                    const montoConfigurado = index === 0
                        ? (Number(poliza.primerPago) || (numPagos === 1 ? Number(poliza.primaTotal) || 0 : 0))
                        : Number(poliza.montoAbono) || 0;
                    return {
                        numeroPago: index + 1,
                        fechaEsperada: fechasPagos[index],
                        montoPago: Number(pagoRegistrado?.monto ?? montoConfigurado) || 0,
                        estadoPago: getEstadoPago(poliza, index, fechasPagos[index])
                    };
                });

            // Generar filas con los recibos reales; usar pagos configurados en pólizas legacy.
            pagosExportar.forEach((pago, indicePago) => {
                const fechaLimite = pago.fechaEsperada ? new Date(pago.fechaEsperada) : null;
                worksheet.addRow({
                    mes: obtenerMesReporte(poliza.fechas?.inicio),
                    socio: poliza.asesorId?.username || poliza.asesorNombre || 'General',
                    vigInicial: formatearFechaReporte(poliza.fechas?.inicio),
                    vigFinal: formatearFechaReporte(poliza.fechas?.vencimiento),
                    cliente: poliza.cliente,
                    recibo: pago.numeroPago,
                    fechaLimite: formatearFechaReporte(pago.fechaEsperada),
                    mesPago: obtenerMesReporte(pago.fechaEsperada),
                    anio: fechaLimite && !Number.isNaN(fechaLimite.getTime()) ? fechaLimite.getFullYear() : '',
                    poliza: poliza.numeroPoliza,
                    formaPago: poliza.tipoPago,
                    aseguradora: poliza.aseguradora,
                    primaNeta: calcularPagoNeto(
                        poliza.primaNeta,
                        pagosExportar.length,
                        indicePago,
                        {
                            otrosServiciosContratados: poliza.otrosServiciosContratados,
                            primaTotal: poliza.primaTotal,
                            gastosExpedicion: poliza.gastosExpedicion,
                            montoAbono: poliza.montoAbono,
                            primerPago: poliza.primerPago,
                            emisionEnPrimerPago: poliza.emisionEnPrimerPago
                        }
                    ),
                    primaTotal: Number(pago.montoPago) || 0,
                    estatus: pago.estadoPago,
                    comision: poliza.comision ?? ''
                });
            });
        });

        // Enviar archivo
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        const sufijoAsesor = asesorExportado
            ? `_Asesor_${String(asesorExportado.username || 'asesor').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_|_$/g, '')}`
            : '';
        res.setHeader('Content-Disposition', `attachment; filename=Reporte_Polizas${sufijoAsesor}_${new Date().toISOString().split('T')[0]}.xlsx`);

        await workbook.xlsx.write(res);
        res.end();
    } catch (error) {
        console.error('[exportarReporteExcel] Error:', error);
        res.status(500).json({ error: 'Error al exportar reporte Excel', details: error.message });
    }
};

// ==========================================
// EXPORTAR REPORTE PDF (CON DESGLOSE DE PAGOS)
// ==========================================
const exportarReportePDF = async (req, res) => {
    try {
        const empresaId = req.user.empresaId;
        const userRole = req.user.role;
        const userId = req.user._id || req.user.id;
        const solicitudReporte = obtenerSolicitudReporte(req, res);
        if (!solicitudReporte) return;

        // Construir filtro
        let filtro = { empresaId, deletedAt: null };
        if (solicitudReporte.tipoReporte === 'cobranza') {
            filtro = excluirPolizasCanceladas(filtro);
        }
        if (solicitudReporte.filtroFechas) Object.assign(filtro, solicitudReporte.filtroFechas);
        if (userRole !== 'admin') {
            filtro.asesorId = userId;
        }

        let asesorExportado = null;
        const asesorIdSolicitado = userRole === 'admin' ? req.query.asesorId : String(userId || '');
        if (asesorIdSolicitado && asesorIdSolicitado !== 'todos') {
            if (!mongoose.Types.ObjectId.isValid(asesorIdSolicitado)) {
                return res.status(400).json({ error: 'El asesor seleccionado no es válido' });
            }
            asesorExportado = await Usuario.findOne({ _id: asesorIdSolicitado, empresaId }).select('username').lean();
            if (!asesorExportado) {
                return res.status(404).json({ error: 'Asesor no encontrado en esta empresa' });
            }
            filtro.asesorId = asesorExportado._id;
        }

        const polizas = await Poliza.find(filtro).populate('asesorId', 'username').sort({ createdAt: -1 }).lean();

        if (solicitudReporte.tipoReporte === 'emisiones') {
            polizas.sort((a, b) => new Date(a.fechas.inicio) - new Date(b.fechas.inicio));
            await exportarEmisionesPDF(polizas, res, req.query);
            return;
        }

        const filasCobranza = obtenerFilasReporteCobranza(polizas, solicitudReporte.mes, { incluirPagados: true })
            .filter(fila => !solicitudReporte.estatus || fila.estadoRecibo === solicitudReporte.estatus);
        await exportarCobranzaPDF(filasCobranza, res);
        return;

        // Obtener configuración de la empresa para el logo
        const config = await Configuracion.findOne({ empresaId });
        const logoBase64 = config?.logoBase64 || null;

        // Crear documento PDF con márgenes
        const doc = new PDFDocument({ margin: 20, size: 'A4', layout: 'landscape', bufferPages: true });

        res.setHeader('Content-Type', 'application/pdf');
        const sufijoAsesor = asesorExportado
            ? `_Asesor_${String(asesorExportado.username || 'asesor').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_|_$/g, '')}`
            : '';
        res.setHeader('Content-Disposition', `attachment; filename=Reporte_Polizas${sufijoAsesor}_${new Date().toISOString().split('T')[0]}.pdf`);

        doc.pipe(res);

        // Logo: Posición X=20, Y=20. Usamos fit: [80, 80] para que no se corte.
        if (logoBase64) {
            try {
                const cleanBase64 = logoBase64.replace(/^data:image\/[a-z]+;base64,/, '');
                const logoBuffer = Buffer.from(cleanBase64, 'base64');
                doc.image(logoBuffer, 20, 20, { 
                    fit: [80, 80], 
                    align: 'left', 
                    valign: 'top' 
                });
            } catch (err) {
                console.warn('[exportarReportePDF] Error al cargar logo:', err);
            }
        }

        // Centrar el título sobre el ancho de la página, independientemente del logo.
        const tituloReporte = asesorExportado
            ? `Reporte de Pólizas - Asesor: ${asesorExportado.username.toUpperCase()}`
            : 'Reporte General de Pólizas';
        doc.fontSize(18).font('Helvetica-Bold').fillColor('#111111')
            .text(tituloReporte, 0, 30, { width: doc.page.width, align: 'center' });
        doc.fontSize(9).font('Helvetica').fillColor('#444444')
            .text(`Fecha: ${new Date().toLocaleDateString()}`, 0, 54, { width: doc.page.width, align: 'center' });

        const tableTop = 100;
        const tableLeft = 20;
        const tableWidth = doc.page.width - (tableLeft * 2);
        const columnRatios = [0.07, 0.115, 0.05, 0.055, 0.06, 0.065, 0.075, 0.06, 0.07, 0.045, 0.07, 0.06, 0.075, 0.06, 0.07];
        const columnWidths = columnRatios.map(ratio => tableWidth * ratio);
        const headers = [
            'Número', 'Cliente', 'Tipo Pago', 'Inicio', 'Vencimiento',
            'Prima Neta', 'Primer Pago / Enganche', 'Monto Abono', 'Prima Total / A Cobrar',
            'No. Pago', 'Fecha Esperada', 'Monto Pago', 'Pago Neto (Base Comisión)', 'Estado Pago', 'Asesor'
        ];
        const headerHeight = 36;
        const cellPadding = 3;

        // Funciones auxiliares (mismas que en Excel)
        const getNumeroPagos = (tipoPago) => {
            switch (tipoPago) {
                case 'mensual': return 12;
                case 'trimestral': return 4;
                case 'semestral': return 2;
                case 'anual': return 1;
                default: return 1;
            }
        };

        const calcularFechasPagos = (fechaInicio, tipoPago, numPagos) => {
            const fechas = [];
            const inicio = new Date(fechaInicio);
            
            for (let i = 0; i < numPagos; i++) {
                const fechaPago = new Date(inicio);
                switch (tipoPago) {
                    case 'mensual':
                        fechaPago.setMonth(inicio.getMonth() + i);
                        break;
                    case 'trimestral':
                        fechaPago.setMonth(inicio.getMonth() + (i * 3));
                        break;
                    case 'semestral':
                        fechaPago.setMonth(inicio.getMonth() + (i * 6));
                        break;
                    case 'anual':
                        fechaPago.setFullYear(inicio.getFullYear() + i);
                        break;
                }
                fechas.push(fechaPago);
            }
            return fechas;
        };

        const getEstadoPago = (poliza, indexPago, fechaEsperada) => {
            if (!poliza.pagos || poliza.pagos.length === 0) {
                return 'Pendiente';
            }
            
            const pagoRegistrado = poliza.pagos[indexPago];
            if (pagoRegistrado) {
                return pagoRegistrado.estado === 'pagado' ? 'Pagado' : 'Pendiente';
            }
            
            const hoy = new Date();
            hoy.setHours(0, 0, 0, 0);
            const fechaEsperadaClean = new Date(fechaEsperada);
            fechaEsperadaClean.setHours(0, 0, 0, 0);
            
            if (fechaEsperadaClean < hoy) {
                return 'Atrasado';
            }
            
            return 'Pendiente';
        };

        const getMontoPago = (poliza, indexPago, numPagos) => {
            if (indexPago === 0 && Number(poliza.primerPago) > 0) return Number(poliza.primerPago);
            if (Number(poliza.montoAbono) > 0) return Number(poliza.montoAbono);
            return (Number(poliza.primaTotal) || 0) / numPagos;
        };

        const formatearMonto = monto => '$' + (Number(monto) || 0).toFixed(2);
        const formatearFecha = fecha => fecha ? new Date(fecha).toLocaleDateString() : '';
        let totalPagoNeto = 0;
        const totalPrimaTotal = polizas.reduce((sum, poliza) => sum + (Number(poliza.primaTotal) || 0), 0);
        const totalPrimaNeta = polizas.reduce((sum, poliza) => sum + (Number(poliza.primaNeta) || 0), 0);

        // Encabezados
        const drawHeaders = (yPos) => {
            doc.fontSize(7).font('Helvetica-Bold');
            let x = tableLeft;
            headers.forEach((header, i) => {
                doc.rect(x, yPos, columnWidths[i], headerHeight).fillAndStroke('#E9ECEF', '#B8B8B8');
                doc.fillColor('#111111').text(header, x + cellPadding, yPos + cellPadding, {
                    width: columnWidths[i] - (cellPadding * 2),
                    height: headerHeight - (cellPadding * 2),
                    align: 'center',
                    valign: 'center'
                });
                x += columnWidths[i];
            });
        };

        drawHeaders(tableTop);

        // Datos con desglose de pagos y altura adaptable al contenido de cada fila.
        doc.fontSize(8).font('Helvetica');
        let y = tableTop + headerHeight + 4;
        let rowIndex = 0;

        polizas.forEach((poliza) => {
            const numPagos = getNumeroPagos(poliza.tipoPago);
            const fechasPagos = calcularFechasPagos(poliza.fechas?.inicio, poliza.tipoPago, numPagos);
            const recibos = poliza.recibos || [];
            const pagosExportar = recibos.length
                ? recibos.map((recibo, index) => {
                    const estadoRecibo = String(recibo.estadoRecibo || recibo.estado || '').toLowerCase();
                    const montoRecibo = recibo.montoRecibo == null ? NaN : Number(recibo.montoRecibo);
                    return {
                        numeroPago: recibo.numeroRecibo || index + 1,
                        fechaEsperada: recibo.fechaVencimientoRecibo || recibo.fechaVencimiento || fechasPagos[index],
                        montoPago: recibo.liquidadoConAjuste === true
                            ? obtenerMontoRealRecibo(recibo)
                            : Number.isFinite(montoRecibo) ? montoRecibo : getMontoPago(poliza, index, numPagos),
                        estadoPago: recibo.liquidadoConAjuste === true || estadoRecibo === 'pagado'
                            ? 'Pagado'
                            : estadoRecibo === 'atrasado'
                                ? 'Atrasado'
                                : estadoRecibo === 'cancelado'
                                    ? 'Cancelado'
                                    : 'Pendiente'
                    };
                })
                : Array.from({ length: numPagos }, (_, index) => ({
                    numeroPago: index + 1,
                    fechaEsperada: fechasPagos[index],
                    montoPago: getMontoPago(poliza, index, numPagos),
                    estadoPago: getEstadoPago(poliza, index, fechasPagos[index])
                }));

            pagosExportar.forEach((pago, indicePago) => {
                const montoPagoNeto = calcularPagoNeto(
                    poliza.primaNeta,
                    pagosExportar.length,
                    indicePago,
                    {
                        otrosServiciosContratados: poliza.otrosServiciosContratados,
                        primaTotal: poliza.primaTotal,
                        gastosExpedicion: poliza.gastosExpedicion,
                        montoAbono: poliza.montoAbono,
                        primerPago: poliza.primerPago,
                        emisionEnPrimerPago: poliza.emisionEnPrimerPago
                    }
                );
                const data = [
                    poliza.numeroPoliza || '',
                    poliza.cliente || '',
                    poliza.tipoPago || '',
                    formatearFecha(poliza.fechas?.inicio),
                    formatearFecha(poliza.fechas?.vencimiento),
                    formatearMonto(poliza.primaNeta),
                    formatearMonto(poliza.primerPago),
                    formatearMonto(poliza.montoAbono),
                    formatearMonto(poliza.primaTotal),
                    pago.numeroPago,
                    formatearFecha(pago.fechaEsperada),
                    formatearMonto(pago.montoPago),
                    formatearMonto(montoPagoNeto),
                    pago.estadoPago,
                    poliza.asesorId?.username || ''
                ].map(value => String(value ?? ''));
                totalPagoNeto = Number((totalPagoNeto + montoPagoNeto).toFixed(2));

                doc.fontSize(8).font('Helvetica');
                const alturasTexto = data.map((text, index) => doc.heightOfString(text, {
                    width: columnWidths[index] - (cellPadding * 2),
                    align: 'center'
                }));
                const rowHeight = Math.max(20, ...alturasTexto.map(height => height + (cellPadding * 2)));

                if (y + rowHeight > doc.page.height - 40) {
                    doc.addPage();
                    y = 20;
                    drawHeaders(y);
                    y += headerHeight + 4;
                }

                let x = tableLeft;
                data.forEach((text, columnIndex) => {
                    const columnWidth = columnWidths[columnIndex];
                    const rowColor = rowIndex % 2 === 0 ? '#F7F7F7' : '#FFFFFF';
                    doc.rect(x, y, columnWidth, rowHeight).fillAndStroke(rowColor, '#D0D0D0');

                    const colorEstado = pago.estadoPago === 'Pagado'
                        ? '#198754'
                        : pago.estadoPago === 'Atrasado'
                            ? '#DC3545'
                            : '#111111';
                    doc.fontSize(8).font('Helvetica').fillColor(columnIndex === 13 ? colorEstado : '#111111');
                    doc.text(text, x + cellPadding, y + cellPadding, {
                        width: columnWidth - (cellPadding * 2),
                        height: rowHeight - (cellPadding * 2),
                        align: 'center',
                        valign: 'center'
                    });
                    x += columnWidth;
                });

                y += rowHeight;
                rowIndex++;
            });
        });

        const totalRow = [
            'TOTAL GENERAL', '', '', '', '',
            formatearMonto(totalPrimaNeta), '', '', formatearMonto(totalPrimaTotal),
            '', '', '', formatearMonto(totalPagoNeto), '', ''
        ];

        doc.font('Helvetica-Bold').fillColor('#111111');
        let x = tableLeft;
        const totalRowHeight = 24;
        if (y + totalRowHeight > doc.page.height - 40) {
            doc.addPage();
            y = 20;
        }
        totalRow.forEach((text, columnIndex) => {
            const columnWidth = columnWidths[columnIndex];
            doc.rect(x, y, columnWidth, totalRowHeight).fillAndStroke('#EAF7EA', '#8BCF8A');
            doc.text(String(text), x + cellPadding, y + cellPadding, {
                width: columnWidth - (cellPadding * 2),
                height: totalRowHeight - (cellPadding * 2),
                align: 'center',
                valign: 'center'
            });
            x += columnWidth;
        });

        // Pie de página (Numeración)
        const pages = doc.bufferedPageRange();
        for (let i = pages.start; i < pages.start + pages.count; i++) {
            doc.switchToPage(i);
            doc.fontSize(8).text(
                `Página ${i + 1} de ${pages.count}`,
                20, doc.page.height - 30, { align: 'center' }
            );
        }

        doc.end();
    } catch (error) {
        console.error('[exportarReportePDF] Error:', error);
        if (res.headersSent) {
            res.destroy(error);
            return;
        }
        res.status(500).json({ error: 'Error al exportar reporte PDF', details: error.message });
    }
};

const actualizarEnlacePago = async (req, res) => {
    try {
        const { id } = req.params;
        const { enlacePago } = req.body;
        const empresaId = req.user.empresaId;

        const poliza = await Poliza.findOne({ _id: id, empresaId, deletedAt: null });

        if (!poliza) {
            return res.status(404).json({ error: 'Póliza no encontrada' });
        }

        poliza.enlacePago = enlacePago || null;
        await poliza.save();

        res.json({
            success: true,
            message: 'Enlace de pago actualizado correctamente',
            enlacePago: poliza.enlacePago
        });
    } catch (error) {
        console.error('[actualizarEnlacePago] Error:', error);
        res.status(500).json({ error: 'Error al actualizar enlace de pago' });
    }
};


const obtenerUrlComprobanteDrive = fileId => `/api/polizas/comprobantes-drive/${encodeURIComponent(fileId)}`;
const obtenerUrlDocumentoPolizaDrive = (polizaId, fileId) =>
    `/api/polizas/${encodeURIComponent(polizaId)}/documentos-drive/${encodeURIComponent(fileId)}`;

function obtenerVigenciaPoliza(poliza) {
    const inicio = poliza?.fechas?.inicio ? new Date(poliza.fechas.inicio) : null;
    const fin = poliza?.fechas?.vencimiento ? new Date(poliza.fechas.vencimiento) : null;
    if (!inicio || !fin || Number.isNaN(inicio.getTime()) || Number.isNaN(fin.getTime())) return '';
    return `${inicio.getFullYear()}-${fin.getFullYear()}`;
}

async function obtenerCarpetasDrivePoliza(poliza) {
    const empresaId = poliza.empresaId;
    const flotillaId = poliza.flotillaId?._id || poliza.flotillaId || null;
    const [empresa, cliente, flotilla] = await Promise.all([
        Empresa.findById(empresaId).select('nombre').lean(),
        poliza.clienteId
            ? Cliente.findOne({ _id: poliza.clienteId, empresaId }).select('nombre').lean()
            : Promise.resolve(null),
        flotillaId
            ? Flotilla.findOne({
                _id: flotillaId,
                empresaId,
                clienteId: poliza.clienteId?._id || poliza.clienteId,
                deletedAt: null
            }).select('nombre driveFolderId')
            : Promise.resolve(null)
    ]);
    if (flotillaId && !flotilla) {
        throw Object.assign(new Error('No se encontró la flotilla asignada a esta póliza.'), { statusCode: 404 });
    }
    const carpetas = await comprobanteStorageService.asegurarCarpetasPoliza({
        nombreEmpresa: empresa?.nombre,
        nombreCliente: cliente?.nombre || poliza.cliente,
        numeroPoliza: poliza.numeroPoliza,
        fechaInicio: poliza.fechas?.inicio,
        fechaFin: poliza.fechas?.vencimiento,
        empresaId,
        clienteId: poliza.clienteId,
        polizaId: poliza._id,
        driveEmpresaFolderId: poliza.driveEmpresaFolderId,
        driveClienteFolderId: poliza.driveClienteFolderId,
        drivePolizaFolderId: poliza.drivePolizaFolderId,
        flotillaNombre: flotilla?.nombre,
        driveFlotillaFolderId: poliza.driveFlotillaFolderId || flotilla?.driveFolderId
    });
    Object.assign(poliza, carpetas);
    if (flotilla && carpetas.driveFlotillaFolderId
        && String(flotilla.driveFolderId || '') !== carpetas.driveFlotillaFolderId) {
        flotilla.driveFolderId = carpetas.driveFlotillaFolderId;
        await flotilla.save();
    }
    return carpetas;
}

async function asegurarSubcarpetaDrivePoliza(poliza, tipo) {
    const carpetas = await obtenerCarpetasDrivePoliza(poliza);
    const claveSubcarpeta = tipo === 'comprobante' ? 'pagos'
        : ['poliza', 'renovacion'].includes(tipo) ? 'poliza'
            : tipo === 'endoso' ? 'endosos'
                : tipo === 'movimientosFlotilla' ? 'movimientosFlotilla'
                    : 'otros';
    const subcarpeta = await comprobanteStorageService.asegurarSubcarpetaPoliza({
        polizaFolderId: carpetas.drivePolizaFolderId,
        tipo,
        folderId: poliza.driveSubcarpetas?.[claveSubcarpeta],
        endososFolderId: poliza.driveSubcarpetas?.endosos
    });
    if (!poliza.driveSubcarpetas) poliza.driveSubcarpetas = {};
    poliza.driveSubcarpetas[subcarpeta.clave] = subcarpeta.id;
    poliza.markModified('driveSubcarpetas');
    return { ...carpetas, driveSubcarpetaFolderId: subcarpeta.id };
}

async function guardarDocumentoPolizaDrive(poliza, archivo, tipo, opciones = {}) {
    const tiposValidos = new Set(['poliza', 'renovacion', 'endoso', 'otro']);
    if (!tiposValidos.has(tipo)) {
        throw Object.assign(new Error('El tipo de documento no es válido.'), { statusCode: 400 });
    }
    if (!archivo || !Buffer.isBuffer(archivo.buffer)
        || archivo.buffer.length === 0
        || archivo.buffer.length > 5 * 1024 * 1024
        || archivo.size !== archivo.buffer.length
        || archivo.mimetype !== 'application/pdf'
        || archivo.buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
        throw Object.assign(new Error('El documento debe ser un PDF válido y no exceder 5 MB.'), { statusCode: 400 });
    }
    if (!poliza.empresaId) {
        throw Object.assign(new Error('No se pudo determinar la empresa para almacenar el documento.'), { statusCode: 403 });
    }

    const tipoCarpeta = opciones.tipoCarpeta || tipo;
    const referenciaMovimientoId = opciones.referenciaMovimientoId
        ? String(opciones.referenciaMovimientoId)
        : null;
    if (referenciaMovimientoId) {
        const documentoExistente = (poliza.documentosDrive || []).find(documento =>
            documento.referenciaMovimientoId === referenciaMovimientoId
        );
        if (documentoExistente) {
            return {
                documento: documentoExistente,
                status: 'reused',
                driveDetails: [{
                    status: 'reused',
                    tipo,
                    polizaId: String(poliza._id),
                    driveFileId: documentoExistente.driveFileId,
                    nombreOriginal: documentoExistente.nombreOriginal
                }]
            };
        }
    }
    let folderId = poliza.drivePolizaFolderId || null;
    try {
        const carpetas = await asegurarSubcarpetaDrivePoliza(poliza, tipoCarpeta);
        folderId = carpetas.driveSubcarpetaFolderId;
        await poliza.save();

        const hash = crypto.createHash('sha256').update(archivo.buffer).digest('hex');
        let driveFileId = tipoCarpeta === 'movimientosFlotilla'
            ? null
            : await buscarArchivoDriveCompartido(poliza, hash, tipo);
        let status = 'reused';
        const prefijos = {
            poliza: 'POLIZA',
            renovacion: 'RENOVACION',
            endoso: 'ENDOSO',
            otro: 'OTRO'
        };
        const etiquetaPoliza = String(poliza.numeroPoliza || poliza._id)
            .replace(/[^a-zA-Z0-9_-]+/g, '_')
            .slice(0, 60) || String(poliza._id);
        const fechaArchivo = new Date().toISOString().slice(0, 10);
        const nombreDrive = normalizarNombreArchivoDrive(
            opciones.nombreArchivo,
            `${prefijos[tipo]}_${etiquetaPoliza}_${fechaArchivo}.pdf`
        );
        if (!driveFileId) {
            const resultadoDrive = await comprobanteStorageService.subirComprobante({
                folderId,
                nombre: nombreDrive,
                body: archivo.buffer,
                mimeType: archivo.mimetype,
                hash,
                tipo,
                polizaId: poliza._id,
                referenceMovementId: referenciaMovimientoId
            });
            driveFileId = resultadoDrive.driveFileId;
            status = resultadoDrive.status;
        } else {
            console.info('[Drive pólizas]', {
                event: 'reused',
                tipo,
                polizaId: String(poliza._id),
                folderId,
                driveFileId
            });
        }

        const nombreOriginal = String(opciones.nombreOriginal || archivo.originalname || nombreDrive)
            .replace(/[\\/\r\n]/g, '_')
            .slice(0, 200);
        const documentoNuevo = {
            driveFileId,
            tipo,
            url: obtenerUrlDocumentoPolizaDrive(poliza._id, driveFileId),
            nombreOriginal,
            mimeType: archivo.mimetype,
            peso: archivo.buffer.length,
            hash,
            vigencia: obtenerVigenciaPoliza(poliza),
            origen: opciones.origen || 'aseguradora',
            subtipo: opciones.subtipo || null,
            referenciaMovimientoId,
            subidoEn: new Date()
        };
        if (!Array.isArray(poliza.documentosDrive)) poliza.documentosDrive = [];
        const documento = poliza.documentosDrive.find(item =>
            item.driveFileId === driveFileId && item.tipo === tipo
        ) || documentoNuevo;
        if (documento === documentoNuevo) poliza.documentosDrive.push(documentoNuevo);
        if (tipo === 'poliza' || !poliza.documentoDriveId) {
            poliza.documentoDriveId = driveFileId;
        }
        await poliza.save();
        return {
            documento,
            status,
            driveDetails: [{
                status,
                tipo,
                polizaId: String(poliza._id),
                driveFileId,
                nombreOriginal: documento.nombreOriginal
            }]
        };
    } catch (error) {
        console.error('[Drive pólizas]', {
            event: 'failed',
            tipo,
            polizaId: String(poliza._id),
            folderId,
            code: error.code || error.response?.status || null,
            message: mensajeDriveSeguro(error)
        });
        throw error;
    }
}

async function guardarPdfMovimientoPoliza(poliza, {
    tipo,
    registro,
    unidades = [],
    archivo = null,
    usuarioNombre,
    origen = 'sistema',
    tipoCarpeta = 'endoso',
    nombreArchivo
}) {
    const referenciaMovimientoId = registro?._id ? String(registro._id) : null;
    const documentoExistente = referenciaMovimientoId
        ? (poliza.documentosDrive || []).find(documento =>
            documento.referenciaMovimientoId === referenciaMovimientoId
        )
        : null;
    if (documentoExistente) {
        return {
            documento: documentoExistente,
            status: 'reused',
            driveDetails: [{
                status: 'reused',
                tipo: 'endoso',
                polizaId: String(poliza._id),
                driveFileId: documentoExistente.driveFileId,
                nombreOriginal: documentoExistente.nombreOriginal
            }]
        };
    }

    const fechaArchivo = new Date().toISOString().slice(0, 10);
    const numeroPoliza = String(poliza.numeroPoliza || poliza._id)
        .replace(/[^a-zA-Z0-9_-]+/g, '_')
        .slice(0, 60);
    const inciso = String(registro?.movimientoUnidad?.inciso || 'NA')
        .replace(/[^a-zA-Z0-9_-]+/g, '_')
        .slice(0, 40);
    const nombresTipo = {
        endoso: `INTERNO_ENDOSO_${numeroPoliza}_${registro?.numeroRecibo || 'END'}_${fechaArchivo}.pdf`,
        alta: `INTERNO_ALTA_${numeroPoliza}_INC-${inciso}_${fechaArchivo}.pdf`,
        baja: `INTERNO_BAJA_${numeroPoliza}_INC-${inciso}_${fechaArchivo}.pdf`,
        alta_masiva: `INTERNO_ALTA_MASIVA_${numeroPoliza}_${fechaArchivo}.pdf`
    };
    const nombre = normalizarNombreArchivoDrive(nombreArchivo || nombresTipo[tipo], 'INTERNO_MOVIMIENTO.pdf');
    let archivoPdf = archivo;
    if (!archivoPdf) {
        const buffer = await pdfMovimientoService.generarPdfMovimiento({
            poliza,
            tipo,
            endoso: registro?.toObject ? registro.toObject() : registro,
            unidades,
            usuarioNombre
        });
        archivoPdf = {
            buffer,
            size: buffer.length,
            mimetype: 'application/pdf',
            originalname: nombre
        };
    }

    return guardarDocumentoPolizaDrive(poliza, archivoPdf, 'endoso', {
        tipoCarpeta,
        origen,
        subtipo: tipo,
        referenciaMovimientoId,
        nombreArchivo: nombre,
        nombreOriginal: nombre
    });
}

async function buscarArchivoDriveCompartido(poliza, hash, tipo) {
    const camposComprobante = tipo === 'comprobante';
    const tiposDocumentoCompatibles = ['poliza', 'renovacion'].includes(tipo)
        ? ['poliza', 'renovacion']
        : [tipo];
    const polizaConArchivo = await Poliza.findOne({
        _id: poliza._id,
        empresaId: poliza.empresaId,
        $or: camposComprobante
            ? [
                { 'recibos.archivosComprobante.hash': hash },
                { 'endosos.archivosComprobante.hash': hash },
                { 'pagos.archivosComprobante.hash': hash }
            ]
            : [{
                'documentosDrive.hash': hash,
                'documentosDrive.tipo': { $in: tiposDocumentoCompatibles }
            }]
    }).select(camposComprobante
        ? 'recibos.archivosComprobante endosos.archivosComprobante pagos.archivosComprobante'
        : 'documentosDrive').lean();
    if (!polizaConArchivo) return null;

    const archivos = camposComprobante
        ? [
            ...(polizaConArchivo.recibos || []).flatMap(item => item.archivosComprobante || []),
            ...(polizaConArchivo.endosos || []).flatMap(item => item.archivosComprobante || []),
            ...(polizaConArchivo.pagos || []).flatMap(item => item.archivosComprobante || [])
        ]
        : (polizaConArchivo.documentosDrive || []).filter(documento =>
            tiposDocumentoCompatibles.includes(documento.tipo)
        );
    for (const archivo of archivos) {
        if (archivo.hash !== hash || !archivo.driveFileId) continue;
        const existente = await comprobanteStorageService.obtenerMetadatosArchivo(archivo.driveFileId);
        if (existente) return archivo.driveFileId;
    }
    return null;
}

function mensajeDriveSeguro(error) {
    return String(error?.message || 'Error desconocido')
        .replace(/Bearer\s+\S+/gi, 'Bearer [dato omitido]')
        .replace(/\b(?:ya29\.[\w.-]+|1\/\/[\w.-]+|GOCSPX-[\w-]+|AIza[\w-]{30,})\b/g, '[dato omitido]')
        .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, '[dato omitido]')
        .replace(/([?&](?:access_token|refresh_token|token|key|client_secret)=)[^&\s]+/gi, '$1[dato omitido]')
        .replace(/(["']?(?:access[_ ]?token|refresh[_ ]?token|client[_ ]?secret|authorization|api[_ ]?key)["']?\s*[:=]\s*["']?)[^,\s"'}]+/gi, '$1[dato omitido]')
        .slice(0, 500);
}

function resumirEstadoDrive(detalles) {
    if (!detalles.length) return 'skipped';
    return detalles.some(detalle => detalle.status === 'uploaded') ? 'uploaded' : 'reused';
}

const guardarComprobantesPago = async (archivos, poliza, numeroRecibo = '') => {
    if (!archivos.length) {
        console.info('[Drive pólizas]', {
            event: 'skipped',
            tipo: 'comprobante',
            polizaId: String(poliza._id),
            message: 'No se recibieron archivos.'
        });
        return { urls: [], archivos: [], driveStatus: 'skipped', driveDetails: [] };
    }
    if (archivos.length > 10) {
        throw new Error('Se permiten hasta 10 comprobantes por pago.');
    }

    const tiposPermitidos = {
        'application/pdf': { extension: 'pdf', valido: buffer => buffer.subarray(0, 5).toString('ascii') === '%PDF-' },
        'image/jpeg': { extension: 'jpg', valido: buffer => buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff },
        'image/png': { extension: 'png', valido: buffer => buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) },
        'application/xml': { extension: 'xml', valido: buffer => validarContenidoXml(buffer) },
        'text/xml': { extension: 'xml', valido: buffer => validarContenidoXml(buffer) }
    };
    const archivosValidados = archivos.map(archivo => {
        const tipo = tiposPermitidos[archivo.mimetype];
        if (!tipo || !Buffer.isBuffer(archivo.buffer)
            || archivo.buffer.length > 5 * 1024 * 1024
            || archivo.size !== archivo.buffer.length
            || !tipo.valido(archivo.buffer)) {
            throw new Error('Cada comprobante debe ser PDF, JPG, PNG o XML válido y no exceder 5 MB.');
        }
        return { archivo, tipo };
    });

    const empresaId = poliza.empresaId;
    if (!empresaId) throw new Error('No se pudo determinar la empresa para almacenar los comprobantes.');
    const urls = [];
    const archivosGuardados = [];
    const driveDetails = [];
    const driveIdsPorHash = new Map();
    let folderId = poliza.driveSubcarpetas?.pagos || null;
    try {
        const carpetas = await asegurarSubcarpetaDrivePoliza(poliza, 'comprobante');
        folderId = carpetas.driveSubcarpetaFolderId;
        for (const { archivo, tipo } of archivosValidados) {
            const hash = crypto.createHash('sha256').update(archivo.buffer).digest('hex');
            const dentroSolicitud = driveIdsPorHash.get(hash);
            const existenteCompartido = dentroSolicitud
                || await buscarArchivoDriveCompartido(poliza, hash, 'comprobante');
            const etiquetaPoliza = String(poliza.numeroPoliza || poliza._id)
                .replace(/[^a-zA-Z0-9_-]+/g, '_')
                .slice(0, 60) || String(poliza._id);
            const etiquetaRecibo = String(numeroRecibo || 'SIN-RECIBO')
                .replace(/[^a-zA-Z0-9_-]+/g, '_')
                .slice(0, 40);
            const fechaArchivo = new Date().toISOString().slice(0, 10);
            const nombreDrive = `REC-${etiquetaRecibo}_${etiquetaPoliza}_${fechaArchivo}.${tipo.extension}`;
            let driveFileId = existenteCompartido;
            let status = 'reused';
            if (!driveFileId) {
                const resultadoDrive = await comprobanteStorageService.subirComprobante({
                    folderId,
                    nombre: nombreDrive,
                    body: archivo.buffer,
                    mimeType: archivo.mimetype,
                    hash,
                    tipo: 'comprobante',
                    polizaId: poliza._id
                });
                driveFileId = resultadoDrive.driveFileId;
                status = resultadoDrive.status;
            } else {
                console.info('[Drive pólizas]', {
                    event: 'reused',
                    tipo: 'comprobante',
                    polizaId: String(poliza._id),
                    folderId,
                    driveFileId
                });
            }
            driveIdsPorHash.set(hash, driveFileId);
            const url = obtenerUrlComprobanteDrive(driveFileId);
            urls.push(url);
            const metadatos = {
                driveFileId,
                url,
                nombreOriginal: String(archivo.originalname || `comprobante.${tipo.extension}`)
                    .replace(/[\\/]/g, '_').slice(0, 200),
                mimeType: archivo.mimetype,
                peso: archivo.buffer.length,
                hash,
                vigencia: obtenerVigenciaPoliza(poliza)
            };
            archivosGuardados.push(metadatos);
            driveDetails.push({
                status,
                tipo: 'comprobante',
                polizaId: String(poliza._id),
                driveFileId,
                nombreOriginal: metadatos.nombreOriginal
            });
        }
    } catch (error) {
        console.error('[Drive pólizas]', {
            event: 'failed',
            tipo: 'comprobante',
            polizaId: String(poliza._id),
            folderId,
            code: error.code || error.response?.status || null,
            message: mensajeDriveSeguro(error)
        });
        throw error;
    }
    return {
        urls,
        archivos: archivosGuardados,
        driveStatus: resumirEstadoDrive(driveDetails),
        driveDetails
    };
};

function validarContenidoXml(buffer) {
    const contenido = buffer.toString('utf8').replace(/^\uFEFF/, '').trim();
    return buffer.length > 0
        && !buffer.includes(0)
        && !contenido.includes('\uFFFD')
        && /^</.test(contenido);
}

const resolverCobranzaConPago = async (req, res) => {
    let driveStatus = 'skipped';
    let driveDetails = [];
    const archivosSubidos = [
        ...(req.files?.comprobantes || []),
        ...(req.files?.comprobante || [])
    ];
    try {
        if (archivosSubidos.length > 10) {
            return res.status(400).json({
                success: false,
                error: 'Se permiten hasta 10 comprobantes por pago.',
                driveStatus: 'error'
            });
        }
        const empresaId = req.user?.empresaId || req.usuario?.empresaId;
        const userId = req.user?._id || req.user?.id || req.usuario?._id || req.usuario?.id;
        const tipoGestor = String(req.body?.gestor || req.body?.tipoGestor || 'asesor').trim();
        const comentarioSolicitado = req.body?.notas ?? req.body?.comentario ?? req.body?.comentarioCobranza;
        const liquidadoConAjusteSolicitado = req.body?.liquidadoConAjuste;
        const notaAjusteSolicitada = req.body?.notaAjuste;
        const referenciaTransaccion = req.body?.referenciaTransaccion ?? req.body?.referenciaPago ?? '';
        const fechaPagoSolicitada = req.body?.fechaPago;
        const fechaPagoTexto = String(fechaPagoSolicitada || '');
        const fechaPagoEsFechaSimple = /^\d{4}-\d{2}-\d{2}$/.test(fechaPagoTexto);
        const fechaPago = fechaPagoSolicitada
            ? new Date(fechaPagoEsFechaSimple ? `${fechaPagoTexto}T12:00:00.000Z` : fechaPagoSolicitada)
            : new Date();
        const montoSolicitado = req.body?.montoPagado ?? req.body?.monto;
        const montoPagoSolicitado = montoSolicitado === undefined ? null : Number(montoSolicitado);
        if (liquidadoConAjusteSolicitado !== undefined
            && ![true, false, 'true', 'false'].includes(liquidadoConAjusteSolicitado)) {
            return res.status(400).json({ success: false, error: 'La opción de liquidación con ajuste no es válida.' });
        }
        const liquidadoConAjuste = liquidadoConAjusteSolicitado === true
            || liquidadoConAjusteSolicitado === 'true';
        if (notaAjusteSolicitada !== undefined
            && (typeof notaAjusteSolicitada !== 'string' || notaAjusteSolicitada.length > 500)) {
            return res.status(400).json({ success: false, error: 'La nota del ajuste debe ser texto de hasta 500 caracteres.' });
        }
        if (comentarioSolicitado !== undefined && typeof comentarioSolicitado !== 'string') {
            return res.status(400).json({ success: false, error: 'El comentario de cobranza debe ser texto.' });
        }
        if (typeof referenciaTransaccion !== 'string' || referenciaTransaccion.length > 250) {
            return res.status(400).json({ success: false, error: 'La referencia debe ser texto de hasta 250 caracteres.' });
        }
        if (fechaPagoSolicitada && (
            Number.isNaN(fechaPago.getTime())
            || (fechaPagoEsFechaSimple && fechaPago.toISOString().slice(0, 10) !== fechaPagoTexto)
        )) {
            return res.status(400).json({ success: false, error: 'La fecha del pago no es válida.' });
        }
        if (montoSolicitado !== undefined && (!Number.isFinite(montoPagoSolicitado) || montoPagoSolicitado <= 0)) {
            return res.status(400).json({ success: false, error: 'El monto de pago debe ser un número mayor que cero.' });
        }
        const comentarioCobranza = comentarioSolicitado?.trim() || '';
        const filtroTenant = req.tenantFilter ?? (empresaId ? { empresaId } : null);
        if (!filtroTenant) {
            return res.status(403).json({ success: false, error: 'No se pudo determinar la empresa del usuario.' });
        }
        if (!userId) {
            return res.status(403).json({ success: false, error: 'No se pudo determinar el usuario que registra el pago.' });
        }
        if (!['asesor', 'cobranza'].includes(tipoGestor)) {
            return res.status(400).json({ success: false, error: 'El tipo de gestor seleccionado no es válido.' });
        }

        const polizaId = req.params.id || req.params.polizaId;
        const poliza = await Poliza.findOne({ _id: polizaId, ...filtroTenant, deletedAt: null });
        if (!poliza) {
            return res.status(404).json({ success: false, error: 'Póliza no encontrada' });
        }
        const reciboSolicitado = req.body?.reciboId ?? req.body?.reciboIndex;
        const reciboTipoSolicitado = String(req.body?.reciboTipo || 'recibo');
        if (!['recibo', 'endoso', 'endosoLegacy'].includes(reciboTipoSolicitado)) {
            return res.status(400).json({ success: false, error: 'El tipo de recibo seleccionado no es válido.' });
        }
        const endosoSeleccionado = reciboTipoSolicitado === 'endoso';
        const endosoLegacySeleccionado = reciboTipoSolicitado === 'endosoLegacy';
        const arregloRecibosSeleccionado = endosoSeleccionado ? poliza.endosos : poliza.recibos;
        let reciboPendiente;
        if (reciboSolicitado !== undefined && reciboSolicitado !== null && String(reciboSolicitado).trim() !== '') {
            const reciboSolicitadoString = String(reciboSolicitado).trim();
            if (mongoose.Types.ObjectId.isValid(reciboSolicitadoString)) {
                reciboPendiente = arregloRecibosSeleccionado?.find(
                    recibo => String(recibo._id) === reciboSolicitadoString
                );
            } else if (/^\d+$/.test(reciboSolicitadoString)) {
                reciboPendiente = arregloRecibosSeleccionado?.[Number(reciboSolicitadoString)];
            } else {
                return res.status(400).json({ success: false, error: 'El recibo seleccionado no es válido.' });
            }
            if (!reciboPendiente) {
                return res.status(404).json({ success: false, error: 'Recibo no encontrado.' });
            }
            if (reciboPendiente.liquidadoConAjuste === true
                || !['pendiente', 'atrasado'].includes(reciboPendiente.estadoRecibo?.toLowerCase())) {
                return res.status(409).json({ success: false, error: 'El recibo seleccionado ya no está pendiente.' });
            }
        } else {
            reciboPendiente = arregloRecibosSeleccionado?.find(
                recibo => recibo.liquidadoConAjuste !== true
                    && ['pendiente', 'atrasado'].includes(recibo.estadoRecibo?.toLowerCase())
            );
        }
        const saldoPendiente = Number(poliza.saldoRestante || poliza.primaTotal) || 0;
        if ((!poliza.recibos || poliza.recibos.length === 0 || !reciboPendiente)
            && !endosoSeleccionado && !endosoLegacySeleccionado && saldoPendiente > 0) {
            const yaTienePagos = poliza.pagos && poliza.pagos.length > 0;
            const montoCobrado = montoPagoSolicitado ?? (Number(yaTienePagos
                ? (poliza.montoAbono || poliza.primaTotal)
                : (poliza.primerPago || poliza.montoAbono || poliza.primaTotal)) || 0);
            const gestorLegacy = tipoGestor === 'asesor' ? poliza.asesorId : userId;
            const comprobantesGuardados = await guardarComprobantesPago(
                archivosSubidos,
                poliza,
                reciboPendiente?.numeroRecibo
            );
            driveStatus = comprobantesGuardados.driveStatus;
            driveDetails = comprobantesGuardados.driveDetails;
            const primerComprobante = comprobantesGuardados.urls[0];

            poliza.pagos.push({
                monto: montoCobrado,
                fechaPago,
                metodoPago: req.body.metodoPago || 'transferencia',
                referenciaTransaccion,
                notas: comentarioCobranza,
                estado: 'pagado',
                ...(comprobantesGuardados.urls.length ? {
                    comprobantes: comprobantesGuardados.urls,
                    comprobante: primerComprobante,
                    reciboUrl: primerComprobante,
                    archivosComprobante: comprobantesGuardados.archivos
                } : {})
            });
            if (!Array.isArray(poliza.historialComentarios)) poliza.historialComentarios = [];
            poliza.historialComentarios.push({
                texto: comentarioCobranza || 'Pago aplicado',
                gestor: gestorLegacy,
                tipo: 'pago'
            });
            poliza.saldoRestante = Math.max(0, saldoPendiente - montoCobrado);
            poliza.estado = 'Activa';
            if (poliza.fechas) {
                const prox = new Date(poliza.proximoPago || poliza.fechas.vencimiento);
                poliza.proximoPago = calcularProximoPago(prox, poliza.tipoPago);
            }
            await poliza.save();
            return res.json({
                success: true,
                message: 'Cobranza legacy resuelta',
                poliza,
                comprobantes: comprobantesGuardados.urls,
                driveStatus,
                driveDetails
            });
        }
        
        const recibo = reciboPendiente;
        if (!recibo) {
            return res.status(409).json({ success: false, error: 'No hay recibos pendientes para esta póliza.' });
        }

        const gestorCobranza = tipoGestor === 'asesor' ? poliza.asesorId : userId;
        const montoPagado = montoPagoSolicitado ?? (Number(recibo.montoRecibo) || 0);
        const montoReciboTotal = Number(recibo.montoRecibo) || 0;
        const montoPagadoAcumulado = (Number(recibo.montoPagado) || 0) + montoPagado;
        const montoOriginalGuardado = recibo.montoOriginal ?? recibo.montoOriginalRecibo;
        const montoOriginalCanonicoExiste = recibo.montoOriginal !== null
            && recibo.montoOriginal !== undefined
            && recibo.montoOriginal !== '';
        const montoOriginalExiste = montoOriginalGuardado !== null
            && montoOriginalGuardado !== undefined
            && montoOriginalGuardado !== ''
            && Number.isFinite(Number(montoOriginalGuardado))
            && Number(montoOriginalGuardado) >= 0;
        const montoOriginal = montoOriginalExiste
            ? Number(montoOriginalGuardado)
            : montoReciboTotal;
        const ajuste = Number((montoPagadoAcumulado - montoOriginal).toFixed(2));
        const notaAjuste = typeof notaAjusteSolicitada === 'string' ? notaAjusteSolicitada.trim() : '';
        const reciboLiquidado = liquidadoConAjuste || endosoSeleccionado || endosoLegacySeleccionado
            || montoPagadoAcumulado >= montoReciboTotal;
        const metodoPago = req.body?.metodoPago || 'efectivo';
        const comprobantesGuardados = await guardarComprobantesPago(
            archivosSubidos,
            poliza,
            recibo.numeroRecibo
        );
        driveStatus = comprobantesGuardados.driveStatus;
        driveDetails = comprobantesGuardados.driveDetails;
        if (comprobantesGuardados.urls.length) {
            const anteriores = Array.isArray(recibo.comprobantes) && recibo.comprobantes.length
                ? recibo.comprobantes
                : [recibo.comprobante || recibo.reciboUrl].filter(Boolean);
            recibo.comprobantes = [...new Set([...anteriores, ...comprobantesGuardados.urls])];
            recibo.comprobante = recibo.comprobantes[0];
            recibo.reciboUrl = recibo.comprobantes[0];
            const archivosPrevios = Array.isArray(recibo.archivosComprobante)
                ? recibo.archivosComprobante
                : [];
            recibo.archivosComprobante = [
                ...archivosPrevios.filter(archivo => !comprobantesGuardados.archivos.some(nuevo => nuevo.driveFileId === archivo.driveFileId)),
                ...comprobantesGuardados.archivos
            ];
        }
        recibo.estadoRecibo = reciboLiquidado
            ? 'pagado'
            : (String(recibo.estadoRecibo || '').toLowerCase() === 'atrasado' ? 'atrasado' : 'pendiente');
        recibo.montoPagado = montoPagadoAcumulado;
        if (liquidadoConAjuste) {
            if (!montoOriginalCanonicoExiste) {
                recibo.montoOriginal = montoOriginal;
            }
            if (recibo.montoOriginalRecibo === null
                || recibo.montoOriginalRecibo === undefined
                || recibo.montoOriginalRecibo === '') {
                recibo.montoOriginalRecibo = montoOriginal;
            }
            recibo.ajuste = ajuste;
            recibo.liquidadoConAjuste = true;
            recibo.diferenciaAjuste = ajuste;
            recibo.notaAjuste = notaAjuste;
            recibo.montoRecibo = montoPagadoAcumulado;
        }
        recibo.fechaPago = fechaPago;
        recibo.metodoPago = metodoPago;
        recibo.referenciaTransaccion = referenciaTransaccion;
        recibo.notas = comentarioCobranza;
        recibo.registradoPor = userId;
        recibo.gestorCobranza = gestorCobranza;
        recibo.comentarioCobranza = comentarioCobranza;
        if (!Array.isArray(recibo.historialComentarios)) recibo.historialComentarios = [];
        recibo.historialComentarios.push({
            texto: comentarioCobranza || 'Pago aplicado',
            gestor: gestorCobranza,
            tipo: 'pago'
        });
        poliza.pagos.push({
            reciboId: recibo._id,
            fechaPago,
            monto: montoPagado,
            estado: 'pagado',
            ...(liquidadoConAjuste ? {
                montoOriginal,
                montoOriginalRecibo: montoOriginal,
                ajuste,
                liquidadoConAjuste: true,
                diferenciaAjuste: ajuste,
                notaAjuste
            } : {}),
            metodoPago,
            referenciaTransaccion,
            notas: comentarioCobranza,
            ...(recibo.comprobantes?.length ? {
                comprobantes: recibo.comprobantes,
                comprobante: recibo.comprobantes[0],
                reciboUrl: recibo.comprobantes[0],
                archivosComprobante: recibo.archivosComprobante
            } : {})
        });

        const recibosPendientesActualizados = [
            ...(poliza.recibos || []),
            ...(poliza.endosos || [])
        ].filter(item => item.liquidadoConAjuste !== true
            && ['pendiente', 'atrasado'].includes(String(item.estadoRecibo || '').toLowerCase()));
        poliza.saldoRestante = recibosPendientesActualizados.reduce(
            (total, item) => total + Math.max(
                0,
                (Number(item.montoRecibo) || 0) - (Number(item.montoPagado) || 0)
            ),
            0
        );
        poliza.saldoPendiente = poliza.saldoRestante;
        poliza.estadoPago = poliza.saldoRestante === 0 ? 'pagado_completo' : 'al_corriente';

        poliza.proximoPago = recibosPendientesActualizados
            .map(item => item.fechaVencimientoRecibo)
            .filter(Boolean)
            .sort((a, b) => new Date(a) - new Date(b))[0] || null;
        if (endosoSeleccionado) poliza.markModified('endosos');

        await poliza.save();
        res.json({
            success: true,
            message: 'Pago registrado correctamente',
            poliza,
            comprobantes: comprobantesGuardados.urls,
            driveStatus,
            driveDetails
        });
    } catch (error) {
        driveStatus = archivosSubidos.length ? 'error' : 'skipped';
        const errorMessage = mensajeDriveSeguro(error);
        console.error('[RESCUE ERROR PAGO]:', {
            polizaId: String(req.params.id || req.params.polizaId || ''),
            code: error.code || error.response?.status || null,
            message: errorMessage
        });
        const esErrorValidacionArchivo = /comprobante|comprobantes/i.test(error.message || '');
        res.status(esErrorValidacionArchivo ? 400 : 500).json({
            success: false,
            error: errorMessage,
            driveStatus,
            ...(archivosSubidos.length ? { driveError: errorMessage } : {})
        });
    }
};

const registrarPagosMasivos = async (req, res) => {
    let driveStatus = 'skipped';
    const driveDetails = [];
    let polizaActualId = '';
    try {
        const userId = req.user?._id || req.user?.id || req.usuario?._id || req.usuario?.id;
        const empresaId = req.user?.empresaId || req.usuario?.empresaId;
        const filtroTenant = req.tenantFilter ?? (empresaId ? { empresaId } : null);
        if (!filtroTenant || !userId) {
            return res.status(403).json({ ok: false, error: 'No se pudo determinar la empresa o el usuario.' });
        }

        let items = req.body?.items;
        if (typeof items === 'string') {
            try {
                items = JSON.parse(items);
            } catch (_error) {
                return res.status(400).json({ ok: false, error: 'La lista de recibos no contiene JSON válido.' });
            }
        }
        if (!Array.isArray(items) || items.length === 0 || items.length > 500) {
            return res.status(400).json({ ok: false, error: 'Selecciona entre 1 y 500 recibos para registrar el pago.' });
        }

        const fechaPago = new Date(req.body?.fechaPago);
        if (!req.body?.fechaPago || Number.isNaN(fechaPago.getTime())) {
            return res.status(400).json({ ok: false, error: 'La fecha de pago no es válida.' });
        }
        const metodoPago = typeof req.body?.metodoPago === 'string' ? req.body.metodoPago.trim() : '';
        const notas = typeof req.body?.notas === 'string' ? req.body.notas.trim() : '';
        if (!metodoPago || metodoPago.length > 100) {
            return res.status(400).json({ ok: false, error: 'El método de pago es obligatorio y no debe exceder 100 caracteres.' });
        }
        if (notas.length > 500) {
            return res.status(400).json({ ok: false, error: 'Las notas no deben exceder 500 caracteres.' });
        }

        const grupos = new Map();
        const combinaciones = new Set();
        for (const item of items) {
            const polizaId = String(item?.polizaId || '').trim();
            const reciboId = String(item?.reciboId || '').trim();
            const montoPagado = Number(item?.montoPagado);
            if (!mongoose.Types.ObjectId.isValid(polizaId)
                || !mongoose.Types.ObjectId.isValid(reciboId)
                || !Number.isFinite(montoPagado)
                || montoPagado <= 0) {
                return res.status(400).json({ ok: false, error: 'Cada recibo debe incluir póliza, recibo y monto válido.' });
            }
            const clave = `${polizaId}:${reciboId}`;
            if (combinaciones.has(clave)) {
                return res.status(400).json({ ok: false, error: 'La selección contiene recibos duplicados.' });
            }
            combinaciones.add(clave);
            if (!grupos.has(polizaId)) grupos.set(polizaId, []);
            grupos.get(polizaId).push({ reciboId, montoPagado });
        }

        const polizasPreparadas = [];
        for (const [polizaId, recibosSolicitados] of grupos) {
            polizaActualId = polizaId;
            const poliza = await Poliza.findOne({
                _id: polizaId,
                ...filtroTenant,
                deletedAt: null
            });
            if (!poliza) {
                return res.status(404).json({ ok: false, error: 'Una de las pólizas seleccionadas no existe o no pertenece a tu empresa.' });
            }

            const recibosPreparados = [];
            for (const solicitado of recibosSolicitados) {
                const recibo = poliza.recibos?.id(solicitado.reciboId);
                if (!recibo) {
                    return res.status(404).json({ ok: false, error: 'Uno de los recibos seleccionados no existe.' });
                }
                const estadoRecibo = String(recibo.estadoRecibo || recibo.estado || 'pendiente').toLowerCase();
                if (!['pendiente', 'atrasado'].includes(estadoRecibo)) {
                    return res.status(409).json({ ok: false, error: `El recibo ${recibo.numeroRecibo || ''} ya no está pendiente.` });
                }
                recibosPreparados.push({ recibo, montoPagado: solicitado.montoPagado });
            }
            polizasPreparadas.push({ poliza, recibos: recibosPreparados });
        }

        const comprobantesPorPoliza = new Map();
        if (req.file) {
            const tiposPermitidos = {
                'application/pdf': { extension: 'pdf', valido: buffer => buffer.subarray(0, 5).toString('ascii') === '%PDF-' },
                'image/jpeg': { extension: 'jpg', valido: buffer => buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff },
                'image/png': { extension: 'png', valido: buffer => buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) }
            };
            const tipo = tiposPermitidos[req.file.mimetype];
            if (!tipo || req.file.size > 5 * 1024 * 1024 || !tipo.valido(req.file.buffer)) {
                return res.status(400).json({
                    ok: false,
                    error: 'El comprobante debe ser PDF, JPG o PNG válido y no exceder 5 MB.',
                    driveStatus: 'error'
                });
            }
            for (const { poliza, recibos } of polizasPreparadas) {
                polizaActualId = String(poliza._id);
                const guardados = await guardarComprobantesPago(
                    [req.file],
                    poliza,
                    recibos[0]?.recibo.numeroRecibo
                );
                comprobantesPorPoliza.set(String(poliza._id), {
                    url: guardados.urls[0],
                    archivo: guardados.archivos[0],
                    driveStatus: guardados.driveStatus,
                    driveDetails: guardados.driveDetails
                });
                driveDetails.push(...guardados.driveDetails);
            }
        }

        for (const { poliza, recibos } of polizasPreparadas) {
            const comprobante = comprobantesPorPoliza.get(String(poliza._id));
            const comprobanteUrl = comprobante?.url;
            const archivoComprobanteDrive = comprobante?.archivo;
            for (const { recibo, montoPagado } of recibos) {
                const indiceRecibo = poliza.recibos.findIndex(
                    reciboPoliza => String(reciboPoliza._id) === String(recibo._id)
                );
                recibo.montoRecibo = montoPagado;
                recibo.montoPagoNeto = calcularPagoNeto(
                    poliza.primaNeta,
                    poliza.recibos.length,
                    Math.max(0, indiceRecibo),
                    {
                        otrosServiciosContratados: poliza.otrosServiciosContratados,
                        primaTotal: poliza.primaTotal,
                        gastosExpedicion: poliza.gastosExpedicion,
                        montoAbono: poliza.montoAbono,
                        primerPago: poliza.primerPago,
                        emisionEnPrimerPago: poliza.emisionEnPrimerPago
                    }
                );
                recibo.estadoRecibo = 'pagado';
                recibo.montoPagado = (Number(recibo.montoPagado) || 0) + montoPagado;
                recibo.fechaPago = fechaPago;
                recibo.metodoPago = metodoPago;
                recibo.notas = notas;
                recibo.comentarioCobranza = notas;
                recibo.registradoPor = userId;
                recibo.gestorCobranza = poliza.asesorId || userId;
                if (comprobanteUrl) {
                    recibo.comprobantes = [...new Set([
                        ...(Array.isArray(recibo.comprobantes) ? recibo.comprobantes : []),
                        comprobanteUrl
                    ])];
                    recibo.comprobante = recibo.comprobantes[0];
                    recibo.reciboUrl = recibo.comprobantes[0];
                    recibo.archivosComprobante = [
                        ...(Array.isArray(recibo.archivosComprobante) ? recibo.archivosComprobante : [])
                            .filter(archivo => archivo.driveFileId !== archivoComprobanteDrive.driveFileId),
                        archivoComprobanteDrive
                    ];
                }
                if (!Array.isArray(recibo.historialComentarios)) recibo.historialComentarios = [];
                recibo.historialComentarios.push({
                    texto: notas || 'Pago aplicado',
                    gestor: recibo.gestorCobranza,
                    tipo: 'pago'
                });
                poliza.pagos.push({
                    reciboId: recibo._id,
                    fechaPago,
                    monto: montoPagado,
                    estado: 'pagado',
                    metodoPago,
                    ...(comprobanteUrl ? {
                        reciboUrl: comprobanteUrl,
                        comprobante: comprobanteUrl,
                        comprobantes: [comprobanteUrl],
                        archivosComprobante: [archivoComprobanteDrive]
                    } : {})
                });
            }

            const recibosPendientes = [
                ...(poliza.recibos || []),
                ...(poliza.endosos || [])
            ].filter(recibo => ['pendiente', 'atrasado'].includes(
                String(recibo.estadoRecibo || recibo.estado || '').toLowerCase()
            ));
            poliza.saldoRestante = recibosPendientes.reduce(
                (total, recibo) => total + (Number(recibo.montoRecibo) || 0),
                0
            );
            poliza.estadoPago = poliza.saldoRestante === 0 ? 'pagado_completo' : 'al_corriente';
            poliza.proximoPago = recibosPendientes
                .map(recibo => recibo.fechaVencimientoRecibo)
                .filter(Boolean)
                .sort((a, b) => new Date(a) - new Date(b))[0] || null;

            await poliza.save();
        }

        const estadosDrive = [...comprobantesPorPoliza.values()];
        driveStatus = estadosDrive.some(item => item.driveStatus === 'uploaded')
            ? 'uploaded'
            : estadosDrive.some(item => item.driveStatus === 'reused') ? 'reused' : 'skipped';
        return res.json({
            ok: true,
            polizasActualizadas: polizasPreparadas.length,
            recibosPagados: items.length,
            driveStatus,
            driveDetails
        });
    } catch (error) {
        const errorMessage = mensajeDriveSeguro(error);
        console.error('[Drive pólizas]', {
            event: 'failed',
            tipo: 'comprobante',
            polizaId: polizaActualId,
            code: error.code || error.response?.status || null,
            message: errorMessage
        });
        return res.status(500).json({
            ok: false,
            error: errorMessage || 'Error al registrar los pagos masivos.',
            driveStatus: req.file ? 'error' : driveStatus,
            ...(req.file ? { driveError: errorMessage } : {})
        });
    }
};

function establecerCabecerasArchivoPrivado(res, nombre, mimeType, inline) {
    const nombreSeguro = String(nombre || 'documento')
        .replace(/[\\/\r\n"]/g, '_');
    const nombreAscii = nombreSeguro
        .replace(/[^\x20-\x7E]/g, '_')
        .replace(/["\\;]/g, '_');
    const disposition = inline ? 'inline' : 'attachment';
    res.setHeader('Content-Type', mimeType || 'application/octet-stream');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
        'Content-Disposition',
        `${disposition}; filename="${nombreAscii}"; filename*=UTF-8''${encodeURIComponent(nombreSeguro)}`
    );
}

const obtenerComprobantePago = async (req, res) => {
    try {
        const nombreArchivo = String(req.params.filename || '');
        if (!/^[a-f0-9]{36}\.(?:pdf|jpg|png|xml)$/.test(nombreArchivo)) {
            return res.status(404).json({ error: 'Comprobante no encontrado.' });
        }
        const empresaId = req.user?.empresaId || req.usuario?.empresaId;
        const filtroTenant = req.tenantFilter ?? (empresaId ? { empresaId } : null);
        if (!filtroTenant) {
            return res.status(403).json({ error: 'No se pudo determinar la empresa del usuario.' });
        }
        const urlComprobante = `/api/polizas/comprobantes/${nombreArchivo}`;
        const poliza = await Poliza.findOne({
            ...filtroTenant,
            deletedAt: null,
            $or: [
                { 'recibos.reciboUrl': urlComprobante },
                { 'recibos.comprobante': urlComprobante },
                { 'recibos.comprobantes': urlComprobante },
                { 'endosos.reciboUrl': urlComprobante },
                { 'endosos.comprobante': urlComprobante },
                { 'endosos.comprobantes': urlComprobante },
                { 'pagos.reciboUrl': urlComprobante },
                { 'pagos.comprobante': urlComprobante },
                { 'pagos.comprobantes': urlComprobante }
            ]
        }).select('_id');
        if (!poliza) {
            return res.status(404).json({ error: 'Comprobante no encontrado.' });
        }
        const archivo = path.join(__dirname, '..', 'uploads', 'comprobantes-pago', nombreArchivo);
        const inline = req.query.inline === '1';
        const tiposPorExtension = {
            '.pdf': 'application/pdf',
            '.jpg': 'image/jpeg',
            '.png': 'image/png',
            '.xml': 'application/xml'
        };
        establecerCabecerasArchivoPrivado(
            res,
            nombreArchivo,
            tiposPorExtension[path.extname(nombreArchivo).toLowerCase()],
            inline
        );
        const callbackEnvio = error => {
            if (error) {
                console.error('[obtenerComprobantePago] Error al leer el archivo:', error);
                if (!res.headersSent) res.status(error.statusCode || 404).json({ error: 'No se pudo obtener el comprobante.' });
            }
        };
        return inline
            ? res.sendFile(archivo, callbackEnvio)
            : res.download(archivo, nombreArchivo, callbackEnvio);
    } catch (error) {
        console.error('[obtenerComprobantePago] Error:', error);
        return res.status(500).json({ error: 'Error al obtener el comprobante.' });
    }
};

const obtenerComprobantePagoDrive = async (req, res) => {
    try {
        const fileId = String(req.params.fileId || '');
        if (!/^[a-zA-Z0-9_-]{1,200}$/.test(fileId)) {
            return res.status(404).json({ error: 'Comprobante no encontrado.' });
        }
        const empresaId = req.user?.empresaId || req.usuario?.empresaId;
        if (!empresaId) {
            return res.status(403).json({ error: 'No se pudo determinar la empresa del usuario.' });
        }
        const poliza = await Poliza.findOne({
            empresaId,
            deletedAt: null,
            $or: [
                { 'recibos.archivosComprobante.driveFileId': fileId },
                { 'endosos.archivosComprobante.driveFileId': fileId },
                { 'pagos.archivosComprobante.driveFileId': fileId }
            ]
        }).select('recibos.archivosComprobante endosos.archivosComprobante pagos.archivosComprobante');
        if (!poliza) {
            return res.status(404).json({ error: 'Comprobante no encontrado.' });
        }
        const archivo = [
            ...(poliza.recibos || []),
            ...(poliza.endosos || []),
            ...(poliza.pagos || [])
        ].flatMap(item => item.archivosComprobante || [])
            .find(item => item.driveFileId === fileId);
        if (!archivo) {
            return res.status(404).json({ error: 'Comprobante no encontrado.' });
        }
        const stream = await comprobanteStorageService.obtenerStreamArchivo(fileId);
        const nombre = String(archivo.nombreOriginal || 'comprobante')
            .replace(/[\\/\r\n"]/g, '_');
        establecerCabecerasArchivoPrivado(res, nombre, archivo.mimeType, req.query.inline === '1');
        stream.on('error', error => {
            console.error('[obtenerComprobantePagoDrive] Error al leer el archivo:', error);
            if (!res.headersSent) res.status(500).end();
            else res.destroy(error);
        });
        return stream.pipe(res);
    } catch (error) {
        console.error('[obtenerComprobantePagoDrive] Error:', error);
        return res.status(500).json({ error: 'Error al obtener el comprobante.' });
    }
};

const subirDocumentoPolizaDrive = async (req, res) => {
    const polizaId = String(req.params.id || '');
    const tipo = String(req.body?.tipo || 'poliza');
    try {
        if (!req.file) {
            console.info('[Drive pólizas]', {
                event: 'skipped',
                tipo,
                polizaId,
                message: 'No se recibió un archivo para guardar.'
            });
            return res.status(400).json({
                success: false,
                driveStatus: 'error',
                error: 'Selecciona un documento PDF de hasta 5 MB.'
            });
        }
        const empresaId = req.tenantFilter?.empresaId || req.user?.empresaId || req.usuario?.empresaId;
        const filtroTenant = req.tenantFilter ?? (empresaId ? { empresaId } : null);
        if (!filtroTenant) {
            return res.status(403).json({
                success: false,
                driveStatus: 'error',
                error: 'No se pudo determinar la empresa del usuario.'
            });
        }
        const poliza = await Poliza.findOne({ _id: polizaId, ...filtroTenant, deletedAt: null });
        if (!poliza) {
            return res.status(404).json({
                success: false,
                driveStatus: 'error',
                error: 'Póliza no encontrada.'
            });
        }
        const guardado = await guardarDocumentoPolizaDrive(poliza, req.file, tipo);
        return res.json({
            success: true,
            driveStatus: guardado.status,
            driveDetails: guardado.driveDetails,
            documento: guardado.documento
        });
    } catch (error) {
        const errorMessage = mensajeDriveSeguro(error);
        console.error('[Drive pólizas]', {
            event: 'failed',
            tipo,
            polizaId,
            code: error.code || error.response?.status || null,
            message: errorMessage
        });
        return res.status(error.statusCode || 500).json({
            success: false,
            driveStatus: 'error',
            error: errorMessage
        });
    }
};

const obtenerDocumentoPolizaDrive = async (req, res) => {
    try {
        const fileId = String(req.params.fileId || '');
        const polizaId = String(req.params.id || '');
        if (!/^[a-zA-Z0-9_-]{1,200}$/.test(fileId)) {
            return res.status(404).json({ error: 'Documento no encontrado.' });
        }
        const empresaId = req.tenantFilter?.empresaId || req.user?.empresaId || req.usuario?.empresaId;
        if (!empresaId) {
            return res.status(403).json({ error: 'No se pudo determinar la empresa del usuario.' });
        }
        const poliza = await Poliza.findOne({
            _id: polizaId,
            empresaId,
            deletedAt: null,
            'documentosDrive.driveFileId': fileId
        }).select('documentosDrive');
        const documento = poliza?.documentosDrive?.find(item => item.driveFileId === fileId);
        if (!documento) {
            return res.status(404).json({ error: 'Documento no encontrado.' });
        }
        const stream = await comprobanteStorageService.obtenerStreamArchivo(fileId);
        const nombre = String(documento.nombreOriginal || 'documento.pdf')
            .replace(/[\\/\r\n"]/g, '_');
        establecerCabecerasArchivoPrivado(res, nombre, documento.mimeType || 'application/pdf', req.query.inline === '1');
        stream.on('error', error => {
            console.error('[obtenerDocumentoPolizaDrive] Error al leer el archivo:', mensajeDriveSeguro(error));
            if (!res.headersSent) res.status(500).end();
            else res.destroy(error);
        });
        return stream.pipe(res);
    } catch (error) {
        console.error('[obtenerDocumentoPolizaDrive] Error:', mensajeDriveSeguro(error));
        return res.status(500).json({ error: 'Error al obtener el documento.' });
    }
};

const quitarDocumentoPolizaDrive = async (req, res) => {
    try {
        const polizaId = String(req.params.id || '');
        const fileId = String(req.params.fileId || '');
        const empresaId = req.tenantFilter?.empresaId || req.user?.empresaId || req.usuario?.empresaId;
        if (!/^[a-zA-Z0-9_-]{1,200}$/.test(fileId)) {
            return res.status(404).json({ success: false, error: 'Documento no encontrado.' });
        }
        if (!empresaId) {
            return res.status(403).json({ success: false, error: 'No se pudo determinar la empresa del usuario.' });
        }
        const poliza = await Poliza.findOne({ _id: polizaId, empresaId, deletedAt: null });
        if (!poliza) {
            return res.status(404).json({ success: false, error: 'Póliza no encontrada.' });
        }
        const indice = (poliza.documentosDrive || []).findIndex(documento =>
            documento.driveFileId === fileId
        );
        if (indice < 0) {
            return res.status(404).json({ success: false, error: 'Documento no encontrado.' });
        }
        const [documento] = poliza.documentosDrive.splice(indice, 1);
        if (poliza.documentoDriveId === fileId) {
            poliza.documentoDriveId = poliza.documentosDrive.find(item => item.tipo === 'poliza')?.driveFileId
                || poliza.documentosDrive[0]?.driveFileId
                || null;
        }
        if (!Array.isArray(poliza.historialComentarios)) poliza.historialComentarios = [];
        poliza.historialComentarios.push({
            texto: `Se quitó el documento ${documento.nombreOriginal || documento.tipo} de la póliza.`,
            gestor: req.user?._id || req.usuario?._id,
            tipo: 'sistema',
            fecha: new Date()
        });
        await poliza.save();
        const drive = await procesarPapeleraComprobantesDrive(poliza, [fileId]);
        return res.json({
            success: true,
            message: 'Documento quitado del historial.',
            driveStatus: drive.driveStatus,
            driveDetails: drive.driveDetails
        });
    } catch (error) {
        console.error('[quitarDocumentoPolizaDrive] Error:', mensajeDriveSeguro(error));
        return res.status(500).json({
            success: false,
            error: 'No se pudo quitar el documento de la póliza.'
        });
    }
};

const enviarAvisoPago = async (req, res) => {
    try {
        const empresaId = req.user?.empresaId || req.usuario?.empresaId;
        const userId = req.user?._id || req.user?.id || req.usuario?._id || req.usuario?.id;
        const filtroTenant = req.tenantFilter ?? (empresaId ? { empresaId } : null);
        if (!filtroTenant || !userId) {
            return res.status(403).json({ success: false, error: 'No se pudo determinar la empresa o el usuario.' });
        }

        const destinatario = typeof req.body?.destinatario === 'string'
            ? req.body.destinatario.trim()
            : '';
        const asunto = typeof req.body?.asunto === 'string' ? req.body.asunto.trim() : '';
        const cuerpo = typeof req.body?.cuerpo === 'string' ? req.body.cuerpo.trim() : '';
        const archivoComprobante = req.body?.archivoComprobante;
        const archivosComprobante = Array.isArray(req.body?.archivosComprobante)
            ? req.body.archivosComprobante
            : archivoComprobante !== undefined && archivoComprobante !== null
                ? [archivoComprobante]
                : [];
        const comprobantesReferenciados = Array.isArray(req.body?.comprobantes)
            ? req.body.comprobantes
            : [];
        if (!destinatario || destinatario.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(destinatario)) {
            return res.status(400).json({ success: false, error: 'El destinatario debe ser un correo válido.' });
        }
        if (!asunto || asunto.length > 200 || /[\r\n]/.test(asunto)) {
            return res.status(400).json({ success: false, error: 'El asunto es obligatorio y no puede exceder 200 caracteres.' });
        }
        if (!cuerpo || cuerpo.length > 20000) {
            return res.status(400).json({ success: false, error: 'El cuerpo es obligatorio y no puede exceder 20000 caracteres.' });
        }

        if (archivosComprobante.length + comprobantesReferenciados.length > 10) {
            return res.status(400).json({ success: false, error: 'Se permiten hasta 10 archivos adjuntos.' });
        }
        let attachments = [];
        if (archivosComprobante.length) {
            const tiposPermitidos = new Set(['application/pdf', 'image/jpeg', 'image/png', 'application/xml', 'text/xml']);
            for (const archivo of archivosComprobante) {
                const nombre = typeof archivo?.name === 'string'
                    ? archivo.name.trim().replace(/[\\/]/g, '_').replace(/[^\w.-]/g, '_').slice(0, 120)
                    : '';
                const contenido = typeof archivo?.content === 'string'
                    ? archivo.content.replace(/^data:[^;]+;base64,/i, '')
                    : '';
                if (!nombre || !tiposPermitidos.has(archivo?.type) || !contenido
                    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(contenido)) {
                    return res.status(400).json({ success: false, error: 'Uno de los comprobantes adjuntos no es válido.' });
                }
                const buffer = Buffer.from(contenido, 'base64');
                if (buffer.length === 0 || buffer.length > 5 * 1024 * 1024) {
                    return res.status(400).json({ success: false, error: 'Cada comprobante no debe exceder 5 MB.' });
                }
                const firmaValida = archivo.type === 'application/pdf'
                    ? buffer.subarray(0, 5).toString('ascii') === '%PDF-'
                    : archivo.type === 'image/png'
                        ? buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
                        : buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
                if (!firmaValida) {
                    return res.status(400).json({ success: false, error: 'El tipo de archivo no coincide con el contenido del comprobante.' });
                }
                attachments.push({ name: nombre, content: contenido });
            }
        }

        const poliza = await Poliza.findOne({
            _id: req.params.id,
            ...filtroTenant,
            deletedAt: null
        });
        if (!poliza) return res.status(404).json({ success: false, error: 'Póliza no encontrada.' });

        if (comprobantesReferenciados.length) {
            const referenciasGuardadas = new Set();
            const archivosDrivePorUrl = new Map();
            for (const recibo of [...(poliza.recibos || []), ...(poliza.endosos || []), ...(poliza.pagos || [])]) {
                for (const url of [
                    ...(Array.isArray(recibo.comprobantes) ? recibo.comprobantes : []),
                    recibo.comprobante,
                    recibo.reciboUrl
                ]) {
                    if (typeof url === 'string') referenciasGuardadas.add(url);
                }
                for (const archivo of recibo.archivosComprobante || []) {
                    if (archivo?.url) {
                        referenciasGuardadas.add(archivo.url);
                        archivosDrivePorUrl.set(archivo.url, archivo);
                    }
                }
            }
            for (const url of comprobantesReferenciados) {
                if (typeof url !== 'string' || !referenciasGuardadas.has(url)) {
                    return res.status(400).json({ success: false, error: 'Uno de los comprobantes seleccionados no pertenece a esta póliza.' });
                }
                const coincidenciaLegacy = url.match(/^\/api\/polizas\/comprobantes\/([a-f0-9]{36}\.(?:pdf|jpg|png|xml))$/);
                const coincidenciaDrive = url.match(/^\/api\/polizas\/comprobantes-drive\/([a-zA-Z0-9_-]{1,200})$/);
                let contenido;
                let nombre;
                if (coincidenciaLegacy) {
                    nombre = coincidenciaLegacy[1];
                    contenido = await fs.promises.readFile(
                        path.join(__dirname, '..', 'uploads', 'comprobantes-pago', nombre)
                    );
                } else if (coincidenciaDrive
                    && archivosDrivePorUrl.get(url)?.driveFileId === coincidenciaDrive[1]) {
                    const metadata = archivosDrivePorUrl.get(url);
                    if (Number(metadata.peso) > 5 * 1024 * 1024) {
                        return res.status(400).json({ success: false, error: 'Cada comprobante no debe exceder 5 MB.' });
                    }
                    const stream = await comprobanteStorageService.obtenerStreamArchivo(metadata.driveFileId);
                    const partes = [];
                    for await (const parte of stream) partes.push(Buffer.from(parte));
                    contenido = Buffer.concat(partes);
                    nombre = String(metadata.nombreOriginal || 'comprobante')
                        .replace(/[\\/]/g, '_').slice(0, 120);
                } else {
                    return res.status(400).json({ success: false, error: 'Uno de los comprobantes seleccionados no es válido.' });
                }
                if (contenido.length > 5 * 1024 * 1024) {
                    return res.status(400).json({ success: false, error: 'Cada comprobante no debe exceder 5 MB.' });
                }
                attachments.push({ name: nombre, content: contenido.toString('base64') });
            }
        }

        const reciboSolicitado = req.body?.reciboId;
        let recibo = null;
        if (reciboSolicitado !== undefined && reciboSolicitado !== null && String(reciboSolicitado).trim()) {
            const reciboId = String(reciboSolicitado).trim();
            if (mongoose.Types.ObjectId.isValid(reciboId)) {
                recibo = poliza.recibos?.id(reciboId) || null;
            } else if (/^\d+$/.test(reciboId)) {
                recibo = poliza.recibos?.[Number(reciboId)] || null;
            } else {
                return res.status(400).json({ success: false, error: 'El recibo seleccionado no es válido.' });
            }
        }

        const empresa = await Empresa.findById(poliza.empresaId)
            .select('nombre notificaciones.email.smtpUser')
            .lean();
        const cuerpoSeguro = sanitizarCuerpoCorreo(
            cuerpo.replace(/\r?\n/g, '<br>')
        );
        await notificationService.enviarEmail({
            empresaId: poliza.empresaId,
            destinatario,
            asunto,
            cuerpo: cuerpoSeguro,
            attachments
        });
        const sentCopySaved = await saveSentCopy({
            destinatarios: [destinatario],
            asunto,
            cuerpo: cuerpoSeguro,
            attachments,
            headers: {},
            empresa,
            followUp: false
        });

        const entradaHistorial = {
            texto: `Aviso de pago enviado a ${destinatario}: ${asunto}`,
            gestor: userId,
            tipo: 'correo'
        };
        if (!Array.isArray(poliza.historialComentarios)) poliza.historialComentarios = [];
        poliza.historialComentarios.push(entradaHistorial);
        if (recibo) {
            if (!Array.isArray(recibo.historialComentarios)) recibo.historialComentarios = [];
            recibo.historialComentarios.push(entradaHistorial);
        }
        await poliza.save();

        return res.json({
            success: true,
            message: 'Aviso de pago enviado correctamente.',
            sentCopySaved
        });
    } catch (error) {
        console.error('[enviarAvisoPago] Error:', error);
        return res.status(500).json({ success: false, error: 'No se pudo enviar el aviso de pago.' });
    }
};

const agregarEndoso = async (req, res) => {
    try {
        const empresaId = req.user?.empresaId || req.usuario?.empresaId;
        const filtroTenant = req.tenantFilter ?? (empresaId ? { empresaId } : null);
        if (!filtroTenant) {
            return res.status(403).json({ success: false, error: 'No se pudo determinar la empresa del usuario.' });
        }

        const periodo = typeof req.body?.periodo === 'string' ? req.body.periodo.trim() : '';
        const primaTotalEntrada = req.body?.primaTotal ?? req.body?.monto;
        const primaNetaEntrada = req.body?.primaNeta;
        const monto = Number(primaTotalEntrada);
        const primaNeta = Number(primaNetaEntrada);
        const motivo = typeof req.body?.motivo === 'string' ? req.body.motivo.trim() : '';
        const folioAseguradora = typeof req.body?.folioAseguradora === 'string'
            ? req.body.folioAseguradora.trim()
            : '';
        const notas = typeof req.body?.notas === 'string' ? req.body.notas.trim() : '';
        const vencimientoEntrada = req.body?.vencimiento;
        if (!periodo || periodo.length > 200) {
            return res.status(400).json({ success: false, error: 'El concepto o periodo es obligatorio y no debe exceder 200 caracteres.' });
        }
        if (!Number.isFinite(monto) || monto <= 0) {
            return res.status(400).json({ success: false, error: 'La prima total debe ser un número mayor que cero.' });
        }
        if (primaNetaEntrada === undefined || primaNetaEntrada === null || primaNetaEntrada === ''
            || !Number.isFinite(primaNeta) || primaNeta < 0) {
            return res.status(400).json({ success: false, error: 'La prima neta debe ser un número mayor o igual a cero.' });
        }
        if (primaNeta > monto) {
            return res.status(400).json({ success: false, error: 'La prima neta no puede ser mayor que la prima total.' });
        }
        if (motivo.length > 500 || folioAseguradora.length > 120 || notas.length > 2000) {
            return res.status(400).json({ success: false, error: 'Motivo, folio de aseguradora o notas exceden la longitud permitida.' });
        }
        if (req.file && (!Buffer.isBuffer(req.file.buffer)
            || req.file.buffer.length === 0
            || req.file.buffer.length > 5 * 1024 * 1024
            || req.file.mimetype !== 'application/pdf'
            || req.file.buffer.subarray(0, 5).toString('ascii') !== '%PDF-')) {
            return res.status(400).json({ success: false, error: 'El documento oficial debe ser un PDF válido de hasta 5 MB.' });
        }
        if (typeof vencimientoEntrada !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(vencimientoEntrada)) {
            return res.status(400).json({ success: false, error: 'La fecha de vencimiento no es válida.' });
        }
        const [anio, mes, dia] = vencimientoEntrada.split('-').map(Number);
        const vencimiento = new Date(anio, mes - 1, dia, 12);
        if (vencimiento.getFullYear() !== anio || vencimiento.getMonth() !== mes - 1 || vencimiento.getDate() !== dia) {
            return res.status(400).json({ success: false, error: 'La fecha de vencimiento no es válida.' });
        }
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            return res.status(400).json({ success: false, error: 'El identificador de póliza no es válido.' });
        }

        const poliza = await Poliza.findOne({
            _id: req.params.id,
            ...filtroTenant,
            deletedAt: null
        });
        if (!poliza) return res.status(404).json({ success: false, error: 'Póliza no encontrada.' });

        const recibosBase = poliza.recibos || [];
        const endososLegados = recibosBase
            .filter(recibo => /^END(?:-|$)/i.test(String(recibo.numeroRecibo || '')))
            .map(recibo => recibo.toObject());
        const recibosRegulares = recibosBase.filter(
            recibo => !/^END(?:-|$)/i.test(String(recibo.numeroRecibo || ''))
        );
        const endosos = [...(poliza.endosos || []), ...endososLegados];
        if (endososLegados.length > 0) {
            poliza.set('recibos', recibosRegulares);
            poliza.markModified('recibos');
        }
        const numeroEndoso = endosos.reduce((maximo, recibo) => {
            const numero = Number(String(recibo.numeroRecibo || '').match(/^END-(\d+)$/i)?.[1]);
            return Number.isInteger(numero) ? Math.max(maximo, numero) : maximo;
        }, 0) + 1;

        const reciboEndoso = {
            numeroRecibo: `END-${numeroEndoso}`,
            periodoCobertura: periodo,
            montoRecibo: monto,
            montoPagoNeto: primaNeta,
            fechaEmision: new Date(),
            fechaVencimientoRecibo: vencimiento,
            fechaFinGraciaRecibo: vencimiento,
            estadoRecibo: 'pendiente',
            folioAseguradora,
            motivo,
            notas,
            registradoPor: req.user?._id || req.user?.id || req.usuario?._id || req.usuario?.id,
            registradoPorNombre: obtenerNombreUsuarioRegistro(req.user || req.usuario)
        };
        const indiceInsercion = endosos.findIndex(recibo => {
            if (!recibo.fechaVencimientoRecibo) return false;
            const fechaRecibo = new Date(recibo.fechaVencimientoRecibo);
            return !Number.isNaN(fechaRecibo.getTime()) && fechaRecibo > vencimiento;
        });
        if (indiceInsercion === -1) endosos.push(reciboEndoso);
        else endosos.splice(indiceInsercion, 0, reciboEndoso);
        poliza.set('endosos', endosos);
        poliza.markModified('endosos');

        const recibosPendientes = [...poliza.recibos, ...poliza.endosos].filter(recibo =>
            ['pendiente', 'atrasado'].includes(String(recibo.estadoRecibo || '').toLowerCase())
        );
        poliza.saldoRestante = recibosPendientes.reduce(
            (total, recibo) => total + (Number(recibo.montoRecibo) || 0),
            0
        );
        poliza.proximoPago = recibosPendientes
            .map(recibo => recibo.fechaVencimientoRecibo)
            .filter(Boolean)
            .sort((a, b) => new Date(a) - new Date(b))[0] || null;
        poliza.estadoPago = [...poliza.recibos, ...poliza.endosos].some(recibo =>
            String(recibo.estadoRecibo || '').toLowerCase() === 'pagado'
        ) ? 'al_corriente' : 'pendiente';

        await poliza.save();
        const endosoGuardado = poliza.endosos.find(item =>
            item.numeroRecibo === reciboEndoso.numeroRecibo
        );
        let driveStatus = 'error';
        let driveError = null;
        let driveDetails = [];
        try {
            const fechaArchivo = new Date().toISOString().slice(0, 10);
            const numeroSeguro = String(poliza.numeroPoliza || poliza._id).replace(/[^a-zA-Z0-9_-]+/g, '_');
            const nombreArchivo = req.file
                ? `ENDOSO_${numeroSeguro}_${endosoGuardado.numeroRecibo}_${fechaArchivo}.pdf`
                : undefined;
            const resultadoDrive = await guardarPdfMovimientoPoliza(poliza, {
                tipo: 'endoso',
                registro: endosoGuardado,
                archivo: req.file || null,
                usuarioNombre: endosoGuardado.registradoPorNombre,
                origen: req.file ? 'aseguradora' : 'sistema',
                tipoCarpeta: 'endoso',
                nombreArchivo
            });
            driveStatus = resultadoDrive.status;
            driveDetails = resultadoDrive.driveDetails;
        } catch (error) {
            driveError = mensajeDriveSeguro(error);
            console.error('[Drive movimiento]', {
                event: 'failed',
                tipo: 'endoso',
                polizaId: String(poliza._id),
                referenciaMovimientoId: String(endosoGuardado?._id || ''),
                message: driveError
            });
        }
        return res.status(201).json({
            success: true,
            message: 'Endoso agregado correctamente.',
            driveStatus,
            driveDetails,
            ...(driveError ? { driveError } : {}),
            poliza
        });
    } catch (error) {
        console.error('[agregarEndoso] Error:', error);
        return res.status(500).json({ success: false, error: 'No se pudo agregar el endoso.' });
    }
};

const agregarUnidadFlotilla = async (req, res) => {
    try {
        const empresaId = req.user?.empresaId || req.usuario?.empresaId;
        const filtroTenant = req.tenantFilter ?? (empresaId ? { empresaId } : null);
        if (!filtroTenant) {
            return res.status(403).json({ success: false, error: 'No se pudo determinar la empresa del usuario.' });
        }
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            return res.status(400).json({ success: false, error: 'El identificador de póliza no es válido.' });
        }

        const {
            inciso,
            vehiculo,
            serie = '',
            motor = '',
            placas = '',
            primaNeta = 0,
            primaTotal: primaTotalEntrada = req.body?.primaTotalUnidad ?? 0,
            recargo: recargoEntrada,
            iva: ivaEntrada,
            gastosExpedicion: gastosExpedicionEntrada,
            fechaEfecto: fechaEfectoEntrada,
            prorratearPrima: prorratearPrimaEntrada = false,
            generarEndosoCobro,
            actualizarPrimaGlobal = false,
            motivo: motivoEntrada,
            folioAseguradora: folioAseguradoraEntrada,
            notas: notasEntrada
        } = req.body || {};
        const motivoMovimiento = typeof motivoEntrada === 'string' ? motivoEntrada.trim() : 'Alta de unidad';
        const folioAseguradoraMovimiento = typeof folioAseguradoraEntrada === 'string'
            ? folioAseguradoraEntrada.trim()
            : '';
        const notasMovimiento = typeof notasEntrada === 'string' ? notasEntrada.trim() : '';
        if (motivoMovimiento.length > 500
            || folioAseguradoraMovimiento.length > 120
            || notasMovimiento.length > 2000) {
            return res.status(400).json({ success: false, error: 'El motivo o las notas exceden la longitud permitida.' });
        }
        if (prorratearPrimaEntrada !== undefined && typeof prorratearPrimaEntrada !== 'boolean') {
            return res.status(400).json({ success: false, error: 'La opción de prorrateo no es válida.' });
        }
        let fechaEfecto = new Date();
        if (fechaEfectoEntrada !== undefined && fechaEfectoEntrada !== null && fechaEfectoEntrada !== '') {
            if (typeof fechaEfectoEntrada !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(fechaEfectoEntrada)) {
                return res.status(400).json({ success: false, error: 'La fecha de efecto no es válida.' });
            }
            const fechaEfectoValidada = normalizarFechaLocal(fechaEfectoEntrada);
            const [anio, mes, dia] = fechaEfectoEntrada.split('-').map(Number);
            if (!fechaEfectoValidada
                || fechaEfectoValidada.getFullYear() !== anio
                || fechaEfectoValidada.getMonth() !== mes - 1
                || fechaEfectoValidada.getDate() !== dia) {
                return res.status(400).json({ success: false, error: 'La fecha de efecto no es válida.' });
            }
            fechaEfecto = fechaEfectoValidada;
        }
        const prorratearPrima = prorratearPrimaEntrada === true;
        const gastosExpedicionNumero = gastosExpedicionEntrada === undefined
            || gastosExpedicionEntrada === null
            || gastosExpedicionEntrada === ''
            ? null
            : Number(gastosExpedicionEntrada);
        const recargoCapturado = recargoEntrada === undefined || recargoEntrada === null || recargoEntrada === ''
            ? null
            : Number(recargoEntrada);
        const ivaCapturado = ivaEntrada === undefined || ivaEntrada === null || ivaEntrada === ''
            ? null
            : Number(ivaEntrada);
        if (req.body?.previewOnly !== undefined && typeof req.body.previewOnly !== 'boolean'
            || req.body?.confirmarMovimiento !== undefined && typeof req.body.confirmarMovimiento !== 'boolean') {
            return res.status(400).json({ success: false, error: 'La confirmación del movimiento no es válida.' });
        }
        const incisoNormalizado = typeof inciso === 'string' ? inciso.trim() : '';
        const vehiculoNormalizado = typeof vehiculo === 'string' ? vehiculo.trim() : '';
        const primaNetaNumero = Number(primaNeta);
        const primaTotalNumero = Number(primaTotalEntrada);
        if (!incisoNormalizado || !vehiculoNormalizado) {
            return res.status(400).json({ success: false, error: 'El inciso y el vehículo son obligatorios.' });
        }
        if ([serie, motor, placas].some(valor => typeof valor !== 'string')) {
            return res.status(400).json({ success: false, error: 'Serie, motor y placas deben ser texto.' });
        }
        if (!Number.isFinite(primaNetaNumero) || primaNetaNumero < 0
            || !Number.isFinite(primaTotalNumero) || primaTotalNumero < 0
            || gastosExpedicionNumero !== null
                && (!Number.isFinite(gastosExpedicionNumero) || gastosExpedicionNumero < 0)
            || recargoCapturado !== null
                && (!Number.isFinite(recargoCapturado) || recargoCapturado < 0)
            || ivaCapturado !== null
                && (!Number.isFinite(ivaCapturado) || ivaCapturado < 0)
            || primaNetaNumero > primaTotalNumero) {
            return res.status(400).json({
                success: false,
                error: 'Las primas y el derecho deben ser montos válidos y la prima neta no puede exceder la prima total.'
            });
        }

        const poliza = await Poliza.findOne({
            _id: req.params.id,
            ...filtroTenant,
            deletedAt: null
        });
        if (!poliza) return res.status(404).json({ success: false, error: 'Póliza no encontrada.' });
        if (poliza.tipoPoliza !== 'Flotilla') {
            return res.status(409).json({ success: false, error: 'La póliza debe estar marcada como Flotilla.' });
        }
        if (prorratearPrima) {
            const inicioVigencia = normalizarFechaLocal(poliza.fechas?.inicio);
            const finVigencia = normalizarFechaLocal(poliza.fechas?.vencimiento);
            if (!inicioVigencia || !finVigencia || finVigencia <= inicioVigencia) {
                return res.status(400).json({
                    success: false,
                    error: 'Se requieren fechas de inicio y vencimiento válidas para prorratear por días.'
                });
            }
        }
        const incisoDuplicado = (poliza.unidadesFlotilla || []).some(unidad =>
            unidad.estado === 'activa'
            && String(unidad.inciso).trim().toLowerCase() === incisoNormalizado.toLowerCase()
        );
        if (incisoDuplicado) {
            return res.status(409).json({ success: false, error: 'Ya existe una unidad activa con ese inciso.' });
        }
        const factorProrrateo = prorratearPrima
            ? obtenerFraccionVigenciaPorDias(poliza, fechaEfecto)
            : 1;
        const tasaRecargo = getTasaRecargoPoliza(poliza);
        const derechoUnitarioPredeterminado = prepararDerechoUnidadesFlotilla(poliza);
        const derechoUnitarioAnual = gastosExpedicionNumero === null
            ? derechoUnitarioPredeterminado
            : gastosExpedicionNumero;
        const primaNetaCapturada = financialCalculator.roundMoney(primaNetaNumero);
        const primaNetaUnidad = prorratearPrima
            ? financialCalculator.roundMoney(primaNetaCapturada * factorProrrateo)
            : primaNetaCapturada;
        const recargoAnualCapturado = recargoCapturado === null
            ? financialCalculator.roundMoney(primaNetaCapturada * tasaRecargo)
            : financialCalculator.roundMoney(recargoCapturado);
        const recargoUnidad = prorratearPrima
            ? financialCalculator.roundMoney(recargoAnualCapturado * factorProrrateo)
            : recargoAnualCapturado;
        const derechoUnidad = prorratearPrima && poliza.emisionEnPrimerPago === false
            ? financialCalculator.roundMoney(derechoUnitarioAnual * factorProrrateo)
            : financialCalculator.roundMoney(derechoUnitarioAnual);
        const desgloseCalculado = financialCalculator.calcularDesglosePrima({
            primaNeta: primaNetaUnidad,
            recargo: recargoUnidad,
            derechoEmision: derechoUnidad,
            ivaPct: 16
        });
        const ivaUnidad = prorratearPrima
            ? desgloseCalculado.iva
            : ivaCapturado === null
                ? desgloseCalculado.iva
                : financialCalculator.roundMoney(ivaCapturado);
        const primaTotalCalculada = financialCalculator.roundMoney(
            primaNetaUnidad + recargoUnidad + derechoUnidad + ivaUnidad
        );
        const primaTotalCapturada = financialCalculator.roundMoney(primaTotalNumero);
        const primaTotalUnidad = prorratearPrima
            ? primaTotalCalculada
            : req.body?.primaTotalUnidad !== undefined || req.body?.primaTotal !== undefined
                ? primaTotalCapturada
                : primaTotalCalculada;
        const unidad = {
            inciso: incisoNormalizado,
            vehiculo: vehiculoNormalizado,
            serie: serie.trim(),
            motor: motor.trim(),
            placas: placas.trim(),
            primaNeta: primaNetaUnidad,
            primaNetaOriginal: primaNetaCapturada,
            recargoPagoFraccionado: recargoUnidad,
            primaTotal: primaTotalUnidad,
            gastosExpedicion: derechoUnidad,
            iva: ivaUnidad,
            estado: 'activa',
            fechaAlta: fechaEfecto,
            fechaBaja: null
        };
        if (req.body?.previewOnly === true) {
            return res.json({
                success: true,
                preview: crearVistaPreviaMovimientoFlotilla(poliza, {
                    tipo: 'Alta',
                    unidadNueva: unidad,
                    fechaEfecto,
                    prorrateoAplicado: prorratearPrima
                        ? `${Math.round(factorProrrateo * 10000) / 100}% según fecha de efecto`
                        : '100% según PDF'
                })
            });
        }
        if (req.body?.confirmarMovimiento !== true) {
            return res.status(409).json({
                success: false,
                error: 'Confirma la vista previa del movimiento antes de guardarlo.'
            });
        }
        const primaTotalAntes = Number(poliza.primaTotal) || 0;
        const recibosPagados = contarRecibosPagados(poliza);
        const derechoPorUnidad = Number.isFinite(Number(unidad.gastosExpedicion))
            ? Number(unidad.gastosExpedicion)
            : derechoUnitarioPredeterminado;
        const ajuste = calcularAjusteMovimientoFlotilla(poliza, {
            tipo: 'Alta',
            unidad,
            tasaRecargo,
            derechoPorUnidad
        });
        poliza.unidadesFlotilla.push(unidad);
        recalcularPrimaGlobalFlotilla(poliza, {
            recargoRate: tasaRecargo,
            primaTotalOverride: primaTotalAntes + ajuste.monto,
            derechoEnSiguientePendiente: poliza.emisionEnPrimerPago !== false
                && recibosPagados > 0
                ? Number(unidad.gastosExpedicion) || 0
                : 0
        });
        if (recibosPagados > 0) {
            redistribuirRecibosPendientesMovimiento(poliza, {
                tipo: 'Alta',
                derechoUnidadNueva: Number(unidad.gastosExpedicion) || 0
            });
        }
        ajuste.monto = financialCalculator.roundMoney(Math.abs(primaTotalAntes - poliza.primaTotal));
        const registroMovimiento = agregarRegistroMovimientoFlotilla(poliza, {
            tipo: 'Alta',
            unidad,
            fechaEfecto,
            ajuste,
            primaTotalAntes,
            primaTotalDespues: poliza.primaTotal,
            motivo: motivoMovimiento,
            folioAseguradora: folioAseguradoraMovimiento,
            notas: notasMovimiento,
            registradoPor: req.user?._id || req.user?.id || req.usuario?._id || req.usuario?.id,
            registradoPorNombre: obtenerNombreUsuarioRegistro(req.user || req.usuario)
        });

        try {
            await poliza.save();
        } catch (error) {
            if (error.name === 'VersionError') {
                return res.status(409).json({
                    success: false,
                    error: 'La póliza cambió mientras se registraba la unidad. Actualiza la información e inténtalo de nuevo.'
                });
            }
            throw error;
        }

        const unidadGuardada = poliza.unidadesFlotilla[poliza.unidadesFlotilla.length - 1];
        let driveStatus = 'error';
        let driveError = null;
        let driveDetails = [];
        try {
            const resultadoDrive = await guardarPdfMovimientoPoliza(poliza, {
                tipo: 'alta',
                registro: registroMovimiento,
                usuarioNombre: obtenerNombreUsuarioRegistro(req.user || req.usuario),
                tipoCarpeta: 'movimientosFlotilla'
            });
            driveStatus = resultadoDrive.status;
            driveDetails = resultadoDrive.driveDetails;
        } catch (error) {
            driveError = mensajeDriveSeguro(error);
            console.error('[Drive movimiento]', {
                event: 'failed',
                tipo: 'alta',
                polizaId: String(poliza._id),
                referenciaMovimientoId: String(registroMovimiento?._id || ''),
                message: driveError
            });
        }
        return res.status(201).json({
            success: true,
            message: 'Unidad agregada, recibos pendientes recalculados y endoso registrado.',
            driveStatus,
            driveDetails,
            ...(driveError ? { driveError } : {}),
            primaGlobalActualizada: true,
            unidad: unidadGuardada,
            poliza
        });
    } catch (error) {
        console.error('[agregarUnidadFlotilla] Error:', error);
        return res.status(error.statusCode || 500).json({
            success: false,
            error: error.statusCode ? error.message : 'No se pudo agregar la unidad a la flotilla.'
        });
    }
};

const actualizarUnidadFlotilla = async (req, res) => {
    try {
        const empresaId = req.user?.empresaId || req.usuario?.empresaId;
        const filtroTenant = req.tenantFilter ?? (empresaId ? { empresaId } : null);
        if (!filtroTenant) {
            return res.status(403).json({ success: false, error: 'No se pudo determinar la empresa del usuario.' });
        }
        if (!mongoose.Types.ObjectId.isValid(req.params.id)
            || !mongoose.Types.ObjectId.isValid(req.params.unidadId)) {
            return res.status(400).json({ success: false, error: 'El identificador de póliza o unidad no es válido.' });
        }
        if (req.body?.actualizarPrimaGlobal !== undefined
            && typeof req.body.actualizarPrimaGlobal !== 'boolean') {
            return res.status(400).json({ success: false, error: 'El modo de actualización de prima debe ser booleano.' });
        }
        const poliza = await Poliza.findOne({
            _id: req.params.id,
            ...filtroTenant,
            deletedAt: null
        });
        if (!poliza) return res.status(404).json({ success: false, error: 'Póliza no encontrada.' });
        if (poliza.tipoPoliza !== 'Flotilla') {
            return res.status(409).json({ success: false, error: 'La póliza debe estar marcada como Flotilla.' });
        }
        const unidad = poliza.unidadesFlotilla.id(req.params.unidadId);
        if (!unidad) return res.status(404).json({ success: false, error: 'Unidad de flotilla no encontrada.' });

        const normalizada = normalizarUnidadFlotilla({ ...unidad.toObject(), ...req.body });
        const incisoDuplicado = (poliza.unidadesFlotilla || []).some(otra =>
            String(otra._id) !== String(unidad._id)
            && otra.estado === 'activa'
            && normalizada.estado === 'activa'
            && String(otra.inciso).trim().toLowerCase() === normalizada.inciso.toLowerCase()
        );
        if (incisoDuplicado) {
            return res.status(409).json({ success: false, error: 'Ya existe otra unidad activa con ese inciso.' });
        }

        Object.assign(unidad, normalizada, {
            estado: unidad.estado,
            fechaAlta: unidad.fechaAlta,
            fechaBaja: unidad.fechaBaja
        });
        actualizarCantidadUnidadesActivas(poliza);
        const actualizarPrimaGlobal = req.body.actualizarPrimaGlobal === true;
        if (actualizarPrimaGlobal) recalcularPrimaGlobalFlotilla(poliza);
        try {
            await poliza.save();
        } catch (error) {
            if (error.name === 'VersionError') {
                return res.status(409).json({
                    success: false,
                    error: 'La póliza cambió mientras se editaba la unidad. Actualiza la información e inténtalo de nuevo.'
                });
            }
            throw error;
        }
        return res.json({
            success: true,
            message: actualizarPrimaGlobal
                ? 'Unidad actualizada y prima global recalculada.'
                : 'Unidad actualizada sin alterar la prima global.',
            unidad,
            poliza
        });
    } catch (error) {
        console.error('[actualizarUnidadFlotilla] Error:', error);
        return res.status(error.statusCode || 500).json({
            success: false,
            error: error.message || 'No se pudo actualizar la unidad.'
        });
    }
};

const importarUnidadesFlotillaMasivo = async (req, res) => {
    try {
        const empresaId = req.user?.empresaId || req.usuario?.empresaId;
        const filtroTenant = req.tenantFilter ?? (empresaId ? { empresaId } : null);
        if (!filtroTenant) {
            return res.status(403).json({ success: false, error: 'No se pudo determinar la empresa del usuario.' });
        }
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            return res.status(400).json({ success: false, error: 'El identificador de póliza no es válido.' });
        }

        const unidadesEntrada = Array.isArray(req.body) ? req.body : req.body?.unidades;
        if (!Array.isArray(unidadesEntrada) || unidadesEntrada.length === 0) {
            return res.status(400).json({ success: false, error: 'El archivo no contiene unidades para importar.' });
        }
        if (unidadesEntrada.length > 500) {
            return res.status(413).json({ success: false, error: 'La importación no puede exceder 500 unidades por lote.' });
        }
        if (req.body?.actualizarPrimaGlobal !== undefined
            && typeof req.body.actualizarPrimaGlobal !== 'boolean') {
            return res.status(400).json({ success: false, error: 'El modo de actualización de prima debe ser booleano.' });
        }
        const actualizarPrimaGlobal = req.body?.actualizarPrimaGlobal !== false;

        const poliza = await Poliza.findOne({
            _id: req.params.id,
            ...filtroTenant,
            deletedAt: null
        });
        if (!poliza) return res.status(404).json({ success: false, error: 'Póliza no encontrada.' });
        if (poliza.tipoPoliza !== 'Flotilla') {
            return res.status(409).json({ success: false, error: 'La póliza debe estar marcada como Flotilla.' });
        }

        const incisosArchivo = new Set();
        const unidadesActivasPorInciso = new Map((poliza.unidadesFlotilla || [])
            .filter(unidad => unidad.estado === 'activa')
            .map(unidad => [normalizarClaveInciso(unidad.inciso), unidad]));
        let actualizadas = 0;
        let creadas = 0;
        const unidadesImportadas = [];
        for (let indice = 0; indice < unidadesEntrada.length; indice++) {
            let unidadNormalizada;
            try {
                unidadNormalizada = normalizarUnidadFlotilla(unidadesEntrada[indice], indice + 1);
            } catch (error) {
                return res.status(400).json({
                    success: false,
                    error: error.message
                });
            }
            const incisoClave = normalizarClaveInciso(unidadNormalizada.inciso);
            if (incisosArchivo.has(incisoClave)) {
                return res.status(409).json({
                    success: false,
                    error: `El inciso "${unidadNormalizada.inciso}" está repetido dentro del archivo (fila ${indice + 2}).`
                });
            }
            incisosArchivo.add(incisoClave);

            const unidadExistente = unidadesActivasPorInciso.get(incisoClave);
            if (unidadExistente) {
                Object.assign(unidadExistente, {
                    inciso: unidadNormalizada.inciso,
                    vehiculo: unidadNormalizada.vehiculo,
                    serie: unidadNormalizada.serie,
                    motor: unidadNormalizada.motor,
                    placas: unidadNormalizada.placas,
                    primaNeta: unidadNormalizada.primaNeta,
                    primaTotal: unidadNormalizada.primaTotal
                });
                unidadesImportadas.push(unidadExistente.toObject());
                actualizadas++;
            } else {
                poliza.unidadesFlotilla.push(unidadNormalizada);
                unidadesActivasPorInciso.set(incisoClave, unidadNormalizada);
                unidadesImportadas.push(unidadNormalizada);
                creadas++;
            }
        }

        const cantidadUnidadesActivas = actualizarCantidadUnidadesActivas(poliza);
        if (actualizarPrimaGlobal) {
            recalcularPrimaGlobalFlotilla(poliza, { incluirDerechoPoliza: false });
        }
        poliza.historialComentarios = poliza.historialComentarios || [];
        poliza.historialComentarios.push({
            texto: `Importación masiva de unidades: ${actualizadas} actualizadas y ${creadas} agregadas.`,
            fecha: new Date(),
            gestor: req.user?._id || req.user?.id || req.usuario?._id || req.usuario?.id,
            tipo: 'sistema'
        });
        const registroImportacion = poliza.historialComentarios[poliza.historialComentarios.length - 1];
        try {
            await poliza.save();
        } catch (error) {
            if (error.name === 'VersionError') {
                return res.status(409).json({
                    success: false,
                    error: 'La póliza cambió durante la importación. Actualiza la información e inténtalo de nuevo.'
                });
            }
            throw error;
        }
        let driveStatus = 'error';
        let driveError = null;
        let driveDetails = [];
        try {
            const resultadoDrive = await guardarPdfMovimientoPoliza(poliza, {
                tipo: 'alta_masiva',
                registro: registroImportacion,
                unidades: unidadesImportadas,
                usuarioNombre: obtenerNombreUsuarioRegistro(req.user || req.usuario),
                tipoCarpeta: 'movimientosFlotilla'
            });
            driveStatus = resultadoDrive.status;
            driveDetails = resultadoDrive.driveDetails;
        } catch (error) {
            driveError = mensajeDriveSeguro(error);
            console.error('[Drive movimiento]', {
                event: 'failed',
                tipo: 'alta_masiva',
                polizaId: String(poliza._id),
                referenciaMovimientoId: String(registroImportacion?._id || ''),
                message: driveError
            });
        }
        return res.json({
            success: true,
            message: actualizarPrimaGlobal
                ? `Se actualizaron ${actualizadas} incisos y se agregaron ${creadas}; se recalculó la prima global.`
                : `Se actualizaron ${actualizadas} incisos y se agregaron ${creadas} en modo silencioso.`,
            importedCount: actualizadas + creadas,
            updatedCount: actualizadas,
            createdCount: creadas,
            driveStatus,
            driveDetails,
            ...(driveError ? { driveError } : {}),
            cantidadUnidadesActivas,
            primaGlobalActualizada: actualizarPrimaGlobal,
            primaNeta: poliza.primaNeta,
            primaTotal: poliza.primaTotal
        });
    } catch (error) {
        console.error('[importarUnidadesFlotillaMasivo] Error:', error);
        return res.status(error.statusCode || 500).json({
            success: false,
            error: error.statusCode ? error.message : 'No se pudieron importar las unidades de flotilla.'
        });
    }
};

const darDeBajaUnidadFlotilla = async (req, res) => {
    try {
        const empresaId = req.user?.empresaId || req.usuario?.empresaId;
        const filtroTenant = req.tenantFilter ?? (empresaId ? { empresaId } : null);
        if (!filtroTenant) {
            return res.status(403).json({ success: false, error: 'No se pudo determinar la empresa del usuario.' });
        }
        if (!mongoose.Types.ObjectId.isValid(req.params.id)
            || !mongoose.Types.ObjectId.isValid(req.params.unidadId)) {
            return res.status(400).json({ success: false, error: 'El identificador de póliza o unidad no es válido.' });
        }
        if (req.body?.descontarPrimaGlobal !== undefined
            && typeof req.body.descontarPrimaGlobal !== 'boolean') {
            return res.status(400).json({ success: false, error: 'La opción de descuento de prima debe ser booleana.' });
        }
        const motivoMovimiento = typeof req.body?.motivo === 'string'
            ? req.body.motivo.trim()
            : 'Baja de unidad';
        const folioAseguradoraMovimiento = typeof req.body?.folioAseguradora === 'string'
            ? req.body.folioAseguradora.trim()
            : '';
        const notasMovimiento = typeof req.body?.notas === 'string' ? req.body.notas.trim() : '';
        if (motivoMovimiento.length > 500
            || folioAseguradoraMovimiento.length > 120
            || notasMovimiento.length > 2000) {
            return res.status(400).json({ success: false, error: 'El motivo o las notas exceden la longitud permitida.' });
        }
        const montoEndosoManual = req.body?.montoEndosoManual === undefined
            || req.body?.montoEndosoManual === null
            || req.body?.montoEndosoManual === ''
            ? undefined
            : Number(req.body.montoEndosoManual);
        if (montoEndosoManual !== undefined
            && (!Number.isFinite(montoEndosoManual) || montoEndosoManual < 0)) {
            return res.status(400).json({ success: false, error: 'El monto manual del endoso debe ser un importe válido mayor o igual a cero.' });
        }
        if (req.body?.previewOnly !== undefined && typeof req.body.previewOnly !== 'boolean'
            || req.body?.confirmarMovimiento !== undefined && typeof req.body.confirmarMovimiento !== 'boolean') {
            return res.status(400).json({ success: false, error: 'La confirmación del movimiento no es válida.' });
        }

        const poliza = await Poliza.findOne({
            _id: req.params.id,
            ...filtroTenant,
            deletedAt: null
        });
        if (!poliza) return res.status(404).json({ success: false, error: 'Póliza no encontrada.' });
        if (poliza.tipoPoliza !== 'Flotilla') {
            return res.status(409).json({ success: false, error: 'La póliza debe estar marcada como Flotilla.' });
        }
        const unidad = poliza.unidadesFlotilla.id(req.params.unidadId);
        if (!unidad) return res.status(404).json({ success: false, error: 'Unidad de flotilla no encontrada.' });
        if (unidad.estado === 'baja') {
            return res.status(409).json({ success: false, error: 'La unidad ya está dada de baja.' });
        }

        if (req.body?.previewOnly === true) {
            return res.json({
                success: true,
                preview: crearVistaPreviaMovimientoFlotilla(poliza, {
                    tipo: 'Baja',
                    unidadExistente: unidad,
                    montoEndosoManual
                })
            });
        }
        if (req.body?.confirmarMovimiento !== true) {
            return res.status(409).json({
                success: false,
                error: 'Confirma la vista previa del movimiento antes de guardarlo.'
            });
        }

        const primaTotalAntes = Number(poliza.primaTotal) || 0;
        const recibosPagados = contarRecibosPagados(poliza);
        const tasaRecargo = getTasaRecargoPoliza(poliza);
        const derechoPorUnidad = prepararDerechoUnidadesFlotilla(poliza);
        if (!(Number(unidad.gastosExpedicion) > 0)) unidad.gastosExpedicion = derechoPorUnidad;
        const ajuste = calcularAjusteMovimientoFlotilla(poliza, {
            tipo: 'Baja',
            unidad,
            tasaRecargo,
            derechoPorUnidad: Number(unidad.gastosExpedicion) || 0,
            montoEndosoManual: recibosPagados > 0 ? montoEndosoManual : undefined
        });
        const derechoDevengado = poliza.emisionEnPrimerPago !== false
            && (poliza.recibos || []).some(recibo =>
                /^REC-1$/i.test(String(recibo.numeroRecibo || '')) && esReciboPagado(recibo)
            );
        const hayPagos = (poliza.recibos || []).some(recibo =>
            esReciboPagado(recibo) || Number(recibo.montoPagado) > 0
        );
        const derechoConservado = recibosPagados > 0
            ? obtenerDerechoDevengadoEnBaja(poliza, unidad)
            : 0;
        unidad.estado = 'baja';
        unidad.fechaBaja = new Date();
        actualizarCantidadUnidadesActivas(poliza);
        recalcularPrimaGlobalFlotilla(poliza, {
            recargoRate: tasaRecargo,
            primaTotalOverride: hayPagos
                ? primaTotalAntes - ajuste.monto
                : undefined,
            derechoDevengadoAdicional: derechoConservado
        });
        if (recibosPagados > 0) {
            redistribuirRecibosPendientesMovimiento(poliza, { tipo: 'Baja' });
        }
        ajuste.monto = financialCalculator.roundMoney(Math.abs(primaTotalAntes - poliza.primaTotal));
        const registroMovimiento = agregarRegistroMovimientoFlotilla(poliza, {
            tipo: 'Baja',
            unidad,
            fechaEfecto: unidad.fechaBaja,
            ajuste,
            primaTotalAntes,
            primaTotalDespues: poliza.primaTotal,
            derechoDevengado,
            derechoConservado,
            motivo: motivoMovimiento,
            folioAseguradora: folioAseguradoraMovimiento,
            notas: notasMovimiento,
            registradoPor: req.user?._id || req.user?.id || req.usuario?._id || req.usuario?.id,
            registradoPorNombre: obtenerNombreUsuarioRegistro(req.user || req.usuario)
        });
        try {
            await poliza.save();
        } catch (error) {
            if (error.name === 'VersionError') {
                return res.status(409).json({
                    success: false,
                    error: 'La póliza cambió mientras se daba de baja la unidad. Actualiza la información e inténtalo de nuevo.'
                });
            }
            throw error;
        }
        let driveStatus = 'error';
        let driveError = null;
        let driveDetails = [];
        try {
            const resultadoDrive = await guardarPdfMovimientoPoliza(poliza, {
                tipo: 'baja',
                registro: registroMovimiento,
                usuarioNombre: obtenerNombreUsuarioRegistro(req.user || req.usuario),
                tipoCarpeta: 'movimientosFlotilla'
            });
            driveStatus = resultadoDrive.status;
            driveDetails = resultadoDrive.driveDetails;
        } catch (error) {
            driveError = mensajeDriveSeguro(error);
            console.error('[Drive movimiento]', {
                event: 'failed',
                tipo: 'baja',
                polizaId: String(poliza._id),
                referenciaMovimientoId: String(registroMovimiento?._id || ''),
                message: driveError
            });
        }
        return res.json({
            success: true,
            message: 'Unidad dada de baja, recibos pendientes recalculados y endoso registrado.',
            driveStatus,
            driveDetails,
            ...(driveError ? { driveError } : {}),
            primaGlobalActualizada: true,
            unidad,
            poliza
        });
    } catch (error) {
        console.error('[darDeBajaUnidadFlotilla] Error:', error);
        return res.status(error.statusCode || 500).json({
            success: false,
            error: error.statusCode ? error.message : 'No se pudo dar de baja la unidad.'
        });
    }
};

const actualizarEndosoPagado = async (req, res) => {
    try {
        const userId = req.user?._id || req.user?.id || req.usuario?._id || req.usuario?.id;
        const empresaId = req.user?.empresaId || req.usuario?.empresaId;
        const filtroTenant = req.tenantFilter ?? (empresaId ? { empresaId } : null);
        if (!filtroTenant || !userId) {
            return res.status(403).json({ success: false, error: 'No se pudo determinar la empresa o el usuario.' });
        }
        if (!mongoose.Types.ObjectId.isValid(req.params.id)
            || !mongoose.Types.ObjectId.isValid(req.params.endosoId)) {
            return res.status(400).json({ success: false, error: 'El identificador del endoso no es válido.' });
        }

        const poliza = await Poliza.findOne({
            _id: req.params.id,
            ...filtroTenant,
            deletedAt: null
        });
        if (!poliza) return res.status(404).json({ success: false, error: 'Póliza no encontrada.' });

        const endoso = poliza.endosos.id(req.params.endosoId)
            || poliza.recibos.id(req.params.endosoId);
        if (!endoso) return res.status(404).json({ success: false, error: 'Endoso no encontrado.' });
        if (!['pendiente', 'atrasado'].includes(String(endoso.estadoRecibo).toLowerCase())) {
            return res.status(409).json({ success: false, error: 'Solo se pueden registrar como pagados los endosos pendientes.' });
        }

        const fechaPago = new Date();
        endoso.estadoRecibo = 'pagado';
        endoso.montoPagado = Number(endoso.montoRecibo) || 0;
        endoso.fechaPago = fechaPago;
        endoso.metodoPago = 'manual';
        endoso.registradoPor = userId;
        endoso.gestorCobranza = userId;
        poliza.pagos.push({
            reciboId: endoso._id,
            fechaPago,
            monto: Number(endoso.montoRecibo) || 0,
            estado: 'pagado',
            metodoPago: 'manual'
        });

        const pendientes = [...poliza.recibos, ...poliza.endosos].filter(item =>
            ['pendiente', 'atrasado'].includes(String(item.estadoRecibo || '').toLowerCase())
        );
        poliza.saldoRestante = pendientes.reduce(
            (total, item) => total + (Number(item.montoRecibo) || 0),
            0
        );
        poliza.proximoPago = pendientes
            .map(item => item.fechaVencimientoRecibo)
            .filter(Boolean)
            .sort((a, b) => new Date(a) - new Date(b))[0] || null;
        poliza.estadoPago = poliza.saldoRestante === 0 ? 'pagado_completo' : 'al_corriente';
        if (poliza.endosos.id(req.params.endosoId)) poliza.markModified('endosos');
        else poliza.markModified('recibos');
        await poliza.save();
        return res.json({ success: true, message: 'Endoso marcado como pagado.', poliza });
    } catch (error) {
        console.error('[actualizarEndosoPagado] Error:', error);
        return res.status(500).json({ success: false, error: 'No se pudo actualizar el endoso.' });
    }
};

const enviarAvisoPagoEndoso = async (req, res) => {
    try {
        const userId = req.user?._id || req.user?.id || req.usuario?._id || req.usuario?.id;
        const empresaId = req.user?.empresaId || req.usuario?.empresaId;
        const filtroTenant = req.tenantFilter ?? (empresaId ? { empresaId } : null);
        if (!filtroTenant || !userId) {
            return res.status(403).json({ success: false, error: 'No se pudo determinar la empresa o el usuario.' });
        }
        if (!mongoose.Types.ObjectId.isValid(req.params.id)
            || !mongoose.Types.ObjectId.isValid(req.params.endosoId)) {
            return res.status(400).json({ success: false, error: 'El identificador del endoso no es válido.' });
        }

        const poliza = await Poliza.findOne({
            _id: req.params.id,
            ...filtroTenant,
            deletedAt: null
        });
        if (!poliza) return res.status(404).json({ success: false, error: 'Póliza no encontrada.' });

        const endoso = poliza.endosos.id(req.params.endosoId)
            || poliza.recibos.id(req.params.endosoId);
        if (!endoso) return res.status(404).json({ success: false, error: 'Endoso no encontrado.' });
        if (String(endoso.estadoRecibo || '').toLowerCase() !== 'pagado') {
            return res.status(409).json({ success: false, error: 'Solo se puede enviar aviso de un endoso pagado.' });
        }

        const clienteId = poliza.clienteId?._id || poliza.clienteId;
        const cliente = clienteId
            ? await Cliente.findOne({
                _id: clienteId,
                empresaId: poliza.empresaId || empresaId,
                deletedAt: null
            }).lean()
            : null;
        const destinatario = String(cliente?.email || poliza.clienteEmail || '').trim();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(destinatario)) {
            return res.status(422).json({ success: false, error: 'El cliente no tiene un correo válido registrado.' });
        }
        const nombreCliente = String(cliente?.nombre
            || (typeof poliza.cliente === 'string' ? poliza.cliente : '')
            || 'Cliente');
        const escaparHtml = value => String(value).replace(/[&<>"']/g, caracter => ({
            '&': '&amp;',
            '<': '&lt;',
            '>': '&gt;',
            '"': '&quot;',
            "'": '&#39;'
        })[caracter]);
        const numeroPoliza = String(poliza.numeroPoliza || 'S/N');
        const numeroEndoso = String(endoso.numeroRecibo || endoso.periodoCobertura || 'Endoso');
        const monto = Number(endoso.montoRecibo) || 0;
        const moneda = String(poliza.moneda || 'MXN');
        const montoTexto = new Intl.NumberFormat('es-MX', {
            style: 'currency',
            currency: /^[A-Z]{3}$/.test(moneda) ? moneda : 'MXN'
        }).format(monto);
        const asunto = `Pago confirmado: endoso ${numeroEndoso} · Póliza ${numeroPoliza}`;
        const cuerpo = `<div style="font-family:Arial,sans-serif;color:#333;font-size:14px;">
            <p>Hola ${escaparHtml(nombreCliente)},</p>
            <p>Te confirmamos que registramos el pago del endoso <strong>${escaparHtml(numeroEndoso)}</strong>
            de tu póliza <strong>${escaparHtml(numeroPoliza)}</strong>.</p>
            <p><strong>Monto registrado:</strong> ${escaparHtml(montoTexto)}<br>
            <strong>Fecha de pago:</strong> ${escaparHtml(new Date(endoso.fechaPago || Date.now()).toLocaleDateString('es-MX'))}</p>
            <p>Gracias.</p>
        </div>`;
        await notificationService.enviarEmail({
            empresaId: poliza.empresaId || empresaId,
            destinatario,
            asunto,
            cuerpo
        });
        return res.json({ success: true, message: 'Aviso de pago enviado correctamente.' });
    } catch (error) {
        console.error('[enviarAvisoPagoEndoso] Error:', error);
        return res.status(502).json({ success: false, error: 'No se pudo enviar el aviso de pago del endoso.' });
    }
};

const eliminarEndoso = async (req, res) => {
    try {
        const empresaId = req.user?.empresaId || req.usuario?.empresaId;
        const filtroTenant = req.tenantFilter ?? (empresaId ? { empresaId } : null);
        if (!filtroTenant) {
            return res.status(403).json({ success: false, error: 'No se pudo determinar la empresa del usuario.' });
        }
        if (!mongoose.Types.ObjectId.isValid(req.params.id)
            || !mongoose.Types.ObjectId.isValid(req.params.endosoId)) {
            return res.status(400).json({ success: false, error: 'El identificador del endoso no es válido.' });
        }

        const poliza = await Poliza.findOne({
            _id: req.params.id,
            ...filtroTenant,
            deletedAt: null
        });
        if (!poliza) return res.status(404).json({ success: false, error: 'Póliza no encontrada.' });

        const endosoEnEndosos = poliza.endosos.id(req.params.endosoId);
        const endoso = endosoEnEndosos || poliza.recibos.id(req.params.endosoId);
        if (!endoso) return res.status(404).json({ success: false, error: 'Endoso no encontrado.' });
        if (String(endoso.estadoRecibo).toLowerCase() === 'pagado') {
            return res.status(409).json({ success: false, error: 'No se puede eliminar un endoso pagado.' });
        }

        const endosoId = String(endoso._id);
        const pagosEndoso = (poliza.pagos || []).filter(pago =>
            String(pago.reciboId || '') === endosoId
        );
        const referenciasEndoso = combinarReferenciasComprobante(
            extraerReferenciasDriveComprobante(endoso),
            ...pagosEndoso.map(extraerReferenciasDriveComprobante)
        );
        referenciasEndoso.urls = new Set(
            [...referenciasEndoso.urls].filter(url =>
                /\/(?:comprobantes-drive|documentos-drive)\//.test(url)
            )
        );
        const documentosEndoso = (poliza.documentosDrive || []).filter(documento =>
            String(documento.referenciaMovimientoId || '') === endosoId
        );
        for (const documento of documentosEndoso) {
            if (documento.driveFileId) referenciasEndoso.ids.add(String(documento.driveFileId));
        }

        for (const pago of pagosEndoso) {
            desligarReferenciasComprobante(pago, referenciasEndoso);
        }
        poliza.documentosDrive = (poliza.documentosDrive || []).filter(documento =>
            String(documento.referenciaMovimientoId || '') !== endosoId
        );
        if (referenciasEndoso.ids.has(String(poliza.documentoDriveId || ''))) {
            poliza.documentoDriveId = poliza.documentosDrive.find(documento => documento.tipo === 'poliza')?.driveFileId
                || poliza.documentosDrive[0]?.driveFileId
                || null;
        }
        if (!Array.isArray(poliza.historialComentarios)) poliza.historialComentarios = [];
        poliza.historialComentarios.push({
            texto: endoso.numeroRecibo
                ? `Se eliminó el endoso ${endoso.numeroRecibo}.`
                : 'Se eliminó un endoso de la póliza.',
            gestor: req.user?._id || req.usuario?._id,
            tipo: 'sistema',
            fecha: new Date()
        });

        if (endosoEnEndosos) poliza.endosos.pull(req.params.endosoId);
        else poliza.recibos.pull(req.params.endosoId);
        const pendientes = [...poliza.recibos, ...poliza.endosos].filter(item =>
            ['pendiente', 'atrasado'].includes(String(item.estadoRecibo || '').toLowerCase())
        );
        poliza.saldoRestante = pendientes.reduce(
            (total, item) => total + (Number(item.montoRecibo) || 0),
            0
        );
        poliza.proximoPago = pendientes
            .map(item => item.fechaVencimientoRecibo)
            .filter(Boolean)
            .sort((a, b) => new Date(a) - new Date(b))[0] || null;
        poliza.estadoPago = poliza.saldoRestante === 0 ? 'pagado_completo' : 'al_corriente';
        poliza.markModified(endosoEnEndosos ? 'endosos' : 'recibos');
        await poliza.save();
        const drive = await procesarPapeleraComprobantesDrive(poliza, referenciasEndoso.ids);
        return res.json({
            success: true,
            message: 'Endoso eliminado.',
            poliza,
            driveStatus: drive.driveStatus,
            driveDetails: drive.driveDetails
        });
    } catch (error) {
        console.error('[eliminarEndoso] Error:', error);
        return res.status(500).json({ success: false, error: 'No se pudo eliminar el endoso.' });
    }
};

const agregarNotaPoliza = async (req, res) => {
    try {
        const empresaId = req.user?.empresaId || req.usuario?.empresaId;
        const userId = req.user?._id || req.user?.id || req.usuario?._id || req.usuario?.id;
        const filtroTenant = req.tenantFilter ?? (empresaId ? { empresaId } : null);
        const comentario = typeof req.body?.comentario === 'string' ? req.body.comentario.trim() : '';
        if (!filtroTenant) {
            return res.status(403).json({ success: false, error: 'No se pudo determinar la empresa del usuario.' });
        }
        if (!comentario || comentario.length > 5000) {
            return res.status(400).json({ success: false, error: 'La nota es obligatoria y no puede exceder 5000 caracteres.' });
        }
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            return res.status(400).json({ success: false, error: 'El identificador de póliza no es válido.' });
        }

        const poliza = await Poliza.findOne({
            _id: req.params.id,
            ...filtroTenant,
            deletedAt: null
        });
        if (!poliza) return res.status(404).json({ success: false, error: 'Póliza no encontrada.' });

        if (!Array.isArray(poliza.historialComentarios)) poliza.historialComentarios = [];
        poliza.historialComentarios.push({
            texto: comentario,
            fecha: new Date(),
            ...(userId ? { gestor: userId } : {}),
            tipo: 'nota'
        });
        await poliza.save();

        return res.status(201).json({
            success: true,
            message: 'Nota agregada correctamente.',
            data: poliza.historialComentarios[poliza.historialComentarios.length - 1]
        });
    } catch (error) {
        console.error('[agregarNotaPoliza] Error:', error);
        return res.status(500).json({ success: false, error: 'No se pudo agregar la nota a la póliza.' });
    }
};

const programarRecordatorioPersonalizado = async (req, res) => {
    try {
        const empresaId = req.user?.empresaId || req.usuario?.empresaId;
        const userId = req.user?._id || req.user?.id || req.usuario?._id || req.usuario?.id;
        const filtroTenant = req.tenantFilter ?? (empresaId ? { empresaId } : null);
        if (!filtroTenant || !userId) {
            return res.status(403).json({ success: false, error: 'No se pudo determinar la empresa o el usuario.' });
        }

        const { fechaProgramada, fechaHora1, fechaHora2, destinatario, asunto, mensaje, plantillaId } = req.body || {};
        const recurrencia = req.body?.recurrencia || 'ninguna';
        const diasRecurrenciaEntrada = req.body?.diasRecurrencia;
        const fechasDoblesPresentes = fechaHora1 !== undefined || fechaHora2 !== undefined;
        const fechasProgramadas = fechasDoblesPresentes
            ? [new Date(fechaHora1), new Date(fechaHora2)]
            : [new Date(fechaProgramada)];
        const correo = typeof destinatario === 'string' ? destinatario.trim() : '';
        const asuntoNormalizado = typeof asunto === 'string' ? asunto.trim() : '';
        const mensajeNormalizado = typeof mensaje === 'string' ? mensaje.trim() : '';
        if (fechasDoblesPresentes && recurrencia !== 'mensual_personalizado') {
            return res.status(400).json({ success: false, error: 'Las dos fechas solo se permiten para la recurrencia mensual personalizada.' });
        }
        if (fechasProgramadas.some(fecha => Number.isNaN(fecha.getTime()) || fecha <= new Date())) {
            return res.status(400).json({ success: false, error: 'La fecha del recordatorio debe ser futura y válida.' });
        }
        if (fechasDoblesPresentes && (!fechaHora1 || !fechaHora2)) {
            return res.status(400).json({ success: false, error: 'Selecciona dos fechas válidas en días distintos.' });
        }
        if (correo.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(correo)) {
            return res.status(400).json({ success: false, error: 'El correo destinatario no es válido.' });
        }
        if (!asuntoNormalizado || asuntoNormalizado.length > 200 || /[\r\n]/.test(asuntoNormalizado)) {
            return res.status(400).json({ success: false, error: 'El asunto es obligatorio y no puede exceder 200 caracteres.' });
        }
        if (!mensajeNormalizado || mensajeNormalizado.length > 20000) {
            return res.status(400).json({ success: false, error: 'El mensaje es obligatorio y no puede exceder 20000 caracteres.' });
        }
        if (!['ninguna', 'mensual', 'mensual_personalizado'].includes(recurrencia)) {
            return res.status(400).json({ success: false, error: 'La recurrencia seleccionada no es válida.' });
        }
        let diasRecurrencia = [];
        if (fechasDoblesPresentes) {
            if (!Array.isArray(diasRecurrenciaEntrada) || diasRecurrenciaEntrada.length !== 2) {
                return res.status(400).json({ success: false, error: 'Selecciona los dos días de recurrencia mensual.' });
            }
            diasRecurrencia = diasRecurrenciaEntrada.map(Number);
            if (diasRecurrencia.some(dia => !Number.isInteger(dia) || dia < 1 || dia > 31)
                || diasRecurrencia[0] === diasRecurrencia[1]) {
                return res.status(400).json({ success: false, error: 'Los dos días de recurrencia deben ser distintos y estar entre 1 y 31.' });
            }
        } else if (recurrencia === 'mensual_personalizado') {
            if (!Array.isArray(diasRecurrenciaEntrada) || diasRecurrenciaEntrada.length !== 2) {
                return res.status(400).json({ success: false, error: 'Selecciona exactamente dos días para la recurrencia mensual.' });
            }
            diasRecurrencia = diasRecurrenciaEntrada.map(Number);
            if (diasRecurrencia.some(dia => !Number.isInteger(dia) || dia < 1 || dia > 31)
                || diasRecurrencia[0] === diasRecurrencia[1]) {
                return res.status(400).json({ success: false, error: 'Los dos días de recurrencia deben ser distintos y estar entre 1 y 31.' });
            }
            diasRecurrencia.sort((a, b) => a - b);
        }

        const poliza = await Poliza.findOne({
            _id: req.params.id,
            ...filtroTenant,
            deletedAt: null
        });
        if (!poliza) return res.status(404).json({ success: false, error: 'Póliza no encontrada.' });
        if (bloquearRecordatorioCargoAutomatico(res, poliza)) return;

        let plantilla = null;
        if (plantillaId) {
            if (!mongoose.Types.ObjectId.isValid(plantillaId)) {
                return res.status(400).json({ success: false, error: 'La plantilla seleccionada no es válida.' });
            }
            plantilla = await PlantillaCorreo.findOne({
                _id: plantillaId,
                empresaId: poliza.empresaId
            }).lean();
            if (!plantilla) return res.status(404).json({ success: false, error: 'La plantilla no pertenece a esta empresa.' });
        }

        const nuevosRecordatorios = fechasProgramadas.map((fecha, indice) => ({
            fechaProgramada: fecha,
            destinatario: correo,
            asunto: asuntoNormalizado,
            mensaje: sanitizarCuerpoCorreo(mensajeNormalizado),
            recurrencia: fechasDoblesPresentes ? 'mensual' : recurrencia,
            diaRecurrencia: fechasDoblesPresentes
                ? diasRecurrencia[indice]
                : recurrencia === 'mensual' ? fecha.getUTCDate() : null,
            diasRecurrencia: fechasDoblesPresentes ? [] : diasRecurrencia,
            creadoPor: userId,
            plantillaId: plantilla?._id || null
        }));
        poliza.recordatoriosPersonalizados.push(...nuevosRecordatorios);
        await poliza.save();

        return res.status(201).json({
            success: true,
            message: fechasDoblesPresentes ? 'Dos recordatorios programados correctamente.' : 'Recordatorio programado correctamente.',
            data: fechasDoblesPresentes
                ? poliza.recordatoriosPersonalizados.slice(-nuevosRecordatorios.length)
                : poliza.recordatoriosPersonalizados[poliza.recordatoriosPersonalizados.length - 1]
        });
    } catch (error) {
        console.error('[programarRecordatorioPersonalizado] Error:', error);
        return res.status(500).json({ success: false, error: 'No se pudo programar el recordatorio.' });
    }
};

const cancelarRecordatorioPersonalizado = async (req, res) => {
    try {
        const empresaId = req.user?.empresaId || req.usuario?.empresaId;
        const filtroTenant = req.tenantFilter ?? (empresaId ? { empresaId } : null);
        const { id, recordatorioId } = req.params;
        if (!filtroTenant) {
            return res.status(403).json({ success: false, error: 'No se pudo determinar la empresa del usuario.' });
        }
        if (!mongoose.Types.ObjectId.isValid(id) || !mongoose.Types.ObjectId.isValid(recordatorioId)) {
            return res.status(400).json({ success: false, error: 'El ID de póliza o recordatorio no es válido.' });
        }

        const ahora = new Date();
        const polizaExistente = await Poliza.findOne({ _id: id, ...filtroTenant, deletedAt: null })
            .select('recordatoriosPersonalizados')
            .lean();
        if (!polizaExistente) {
            return res.status(404).json({ success: false, error: 'Póliza no encontrada.' });
        }
        const recordatorioExistente = (polizaExistente.recordatoriosPersonalizados || [])
            .find(item => String(item._id) === String(recordatorioId));
        if (!recordatorioExistente) {
            return res.status(404).json({ success: false, error: 'Recordatorio no encontrado.' });
        }
        if (recordatorioExistente.enviado) {
            return res.status(409).json({ success: false, error: 'El recordatorio ya fue enviado y no puede cancelarse.' });
        }
        if (recordatorioExistente.procesandoHasta && new Date(recordatorioExistente.procesandoHasta) > ahora) {
            return res.status(409).json({ success: false, error: 'El recordatorio ya está en proceso de envío. Intenta de nuevo en unos minutos.' });
        }

        if (recordatorioExistente.origenRecurrenciaId) {
            await Poliza.updateOne(
                {
                    _id: id,
                    ...filtroTenant,
                    deletedAt: null,
                    recordatoriosPersonalizados: {
                        $elemMatch: {
                            _id: recordatorioExistente.origenRecurrenciaId,
                            enviado: true
                        }
                    }
                },
                {
                    $set: {
                        'recordatoriosPersonalizados.$.recurrencia': 'ninguna',
                        'recordatoriosPersonalizados.$.proximaFechaRecurrencia': null
                    }
                }
            );
        }

        const filtroRecordatorioPendiente = {
            _id: recordatorioId,
            enviado: false,
            $or: [
                { procesandoHasta: null },
                { procesandoHasta: { $exists: false } },
                { procesandoHasta: { $lte: ahora } }
            ]
        };
        const poliza = await Poliza.findOneAndUpdate(
            {
                _id: id,
                ...filtroTenant,
                deletedAt: null,
                recordatoriosPersonalizados: { $elemMatch: filtroRecordatorioPendiente }
            },
            { $pull: { recordatoriosPersonalizados: filtroRecordatorioPendiente } },
            { new: true }
        );
        if (poliza) {
            return res.json({ success: true, message: 'Recordatorio cancelado correctamente.' });
        }

        return res.status(409).json({ success: false, error: 'No se pudo cancelar el recordatorio. Actualiza la lista e inténtalo de nuevo.' });
    } catch (error) {
        console.error('[cancelarRecordatorioPersonalizado] Error:', error);
        return res.status(500).json({ success: false, error: 'No se pudo cancelar el recordatorio.' });
    }
};


async function actualizarPolizasVencidas(req, res) {
    const ejecucionManual = Boolean(req || res);
    let empresas;
    if (ejecucionManual) {
        const empresaId = req?.user?.empresaId || req?.empresaId;
        if (req?.user?.role !== 'admin' || !empresaId) {
            return res.status(403).json({
                success: false,
                error: 'Acceso denegado. Solo administradores de una empresa pueden actualizar sus pólizas vencidas.'
            });
        }
        empresas = [empresaId];
    }

    try {
        if (!empresas) {
            empresas = await Poliza.distinct('empresaId', {
                empresaId: { $ne: null },
                estado: {
                    $in: [
                        /^\s*activa\s*$/i,
                        /^\s*por\s+vencer\s*$/i,
                        /^\s*pendiente(?:\s+de)?\s+renovaci[oó]n\s*$/i,
                        /^\s*pendienterenovacion\s*$/i,
                        /^\s*en\s+renovaci[oó]n\s*$/i
                    ]
                },
                $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }]
            });
        }

        const hoyString = new Intl.DateTimeFormat('en-CA', { timeZone: COBRANZA_TZ }).format(new Date());
        const hoyInicio = { $dateFromString: { dateString: hoyString, timezone: COBRANZA_TZ } };
        let contador = 0;

        for (const empresaId of empresas) {
            const resultado = await Poliza.updateMany({
                empresaId,
                estado: {
                    $in: [
                        /^\s*activa\s*$/i,
                        /^\s*por\s+vencer\s*$/i,
                        /^\s*pendiente(?:\s+de)?\s+renovaci[oó]n\s*$/i,
                        /^\s*pendienterenovacion\s*$/i,
                        /^\s*en\s+renovaci[oó]n\s*$/i
                    ]
                },
                $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
                $expr: {
                    $and: [
                        { $ne: [{ $ifNull: ['$fechas.vencimiento', null] }, null] },
                        {
                            $lt: [
                                {
                                    $ifNull: [
                                        '$fechaLimiteRenovacion',
                                        {
                                            $dateAdd: {
                                                startDate: '$fechas.vencimiento',
                                                unit: 'day',
                                                amount: { $ifNull: ['$diasGracia', 30] }
                                            }
                                        }
                                    ]
                                },
                                hoyInicio
                            ]
                        }
                    ]
                }
            }, { $set: { estado: 'Vencida' } });
            contador += resultado.modifiedCount;
        }

        const respuesta = {
            success: true,
            message: 'Limpieza finalizada',
            polizasActualizadas: contador
        };

        if (res) {
            return res.json(respuesta);
        }

        console.log(`[Cron Pólizas] ${respuesta.message} Actualizadas: ${respuesta.polizasActualizadas}`);
        return respuesta;
    } catch (error) {
        console.error('[Actualización pólizas vencidas] Error:', error);
        if (res) {
            return res.status(500).json({
                success: false,
                error: 'Error al actualizar pólizas vencidas.'
            });
        }
        throw error;
    }
}

async function auditarFechasPolizas(req, res) {
    try {
        const polizas = await Poliza.find({
            ...(req.tenantFilter || {}),
            deletedAt: null,
            estado: 'Activa'
        })
            .limit(20)
            .lean();

        const camposFecha = [
            'fechaFin',
            'vigenciaFin',
            'vigenciaAl',
            'fechaVencimiento',
            'vencimiento',
            'fechas.vencimiento'
        ];
        const resultado = polizas.map(poliza => {
            const fechas = {};

            for (const campo of camposFecha) {
                const valor = campo === 'fechas.vencimiento'
                    ? poliza.fechas?.vencimiento
                    : poliza[campo];
                fechas[campo] = {
                    valor: valor === undefined ? '[undefined]' : valor,
                    tipo: typeof valor
                };
            }

            return {
                _id: poliza._id,
                fechas
            };
        });

        return res.json({
            success: true,
            total: resultado.length,
            polizas: resultado
        });
    } catch (error) {
        console.error('[Auditoría fechas pólizas] Error:', error);
        return res.status(500).json({
            success: false,
            error: 'Error al auditar las fechas de las pólizas.'
        });
    }
}

async function auditarVencidasReales(req, res) {
    try {
        const polizas = await Poliza.find({
            ...(req.tenantFilter || {}),
            estado: { $regex: /activa/i }
        }).populate('clienteId', 'nombre').lean();
        const hoy = new Date();
        const vencidas = [];

        for (const poliza of polizas) {
            const fechaObj = new Date(poliza.fechas?.vencimiento);
            if (!Number.isNaN(fechaObj.getTime()) && fechaObj < hoy) {
                vencidas.push({
                    _id: poliza._id,
                    numeroPoliza: poliza.numeroPoliza,
                    nombreCliente: poliza.clienteId?.nombre || poliza.cliente || null,
                    vencimiento: fechaObj.toISOString()
                });
            }
        }

        return res.json({
            success: true,
            totalVencidasEncontradas: vencidas.length,
            detalle: vencidas
        });
    } catch (error) {
        console.error('[Auditoría vencidas reales] Error:', error);
        return res.status(500).json({
            success: false,
            error: 'Error al auditar pólizas vencidas.'
        });
    }
}

module.exports = {
    construirCorreoCobranza,
    obtenerMontoRecibo,
    obtenerFlotillasCliente,
    crearFlotilla,
    actualizarFlotilla,
    crearPoliza,
    previsualizarEmisionesExcel,
    confirmarEmisionesExcel,
    importarPolizasExcel,
    obtenerPolizas,
    obtenerPolizaPorId,
    obtenerDatosTarjetaDesencriptados,
    actualizarPoliza,
    recalcularRecibos,
    regenerarRecibosPendientes,
    cancelarPoliza,
    eliminarPoliza,
    obtenerPapelera,
    restaurarPoliza,
    eliminarDefinitivamente,
    registrarPago,
    registrarPagosMasivos,
    obtenerComprobantePago,
    obtenerComprobantePagoDrive,
    obtenerDocumentoPolizaDrive,
    subirDocumentoPolizaDrive,
    quitarDocumentoPolizaDrive,
    asignarAsesor,
    exportarReporteExcel,
    exportarReportePDF,
    enviarRecordatorioManual,
    calcularVistaPreviaPoliza,
    obtenerMetricasSeguros,
    obtenerMetricasDashboardPredictivo,
    obtenerEventosAgenda,
    migrarFechasAgenda,
    renovarPago,
    eliminarPago,
    actualizarProximoPago,
    enviarRecordatorioCorreo,
    renovarPoliza,
    obtenerCobranzaDiaria,
    obtenerReporteCobranza,
    guardarNotaCobranza,
    registrarEventoWhatsAppCobranza,
    actualizarDatosPagoRecibo,
    actualizarEstatusReciboReporte,
    marcarCobranzaResuelta,
    enviarCorreoCobranzaDiaria,
    actualizarEnlacePago,
    renovarPolizaManual,
    generarCalendarioRecibos,
    resolverCobranzaConPago,
    enviarAvisoPago,
    agregarEndoso,
    agregarUnidadFlotilla,
    actualizarUnidadFlotilla,
    importarUnidadesFlotillaMasivo,
    darDeBajaUnidadFlotilla,
    actualizarEndosoPagado,
    enviarAvisoPagoEndoso,
    eliminarEndoso,
    agregarNotaPoliza,
    programarRecordatorioPersonalizado,
    cancelarRecordatorioPersonalizado,
    actualizarPolizasVencidas,
    obtenerDiasGraciaPoliza,
    auditarFechasPolizas,
    auditarVencidasReales
};
