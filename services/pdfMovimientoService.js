const PDFDocument = require('pdfkit');
const Empresa = require('../models/Empresa');
const Configuracion = require('../models/Configuracion');
const Flotilla = require('../models/Flotilla');

const TITULO = 'COMPROBANTE INTERNO DE MOVIMIENTO';
const PIE = 'Acuse interno generado por el sistema — no sustituye el endoso oficial de la aseguradora.';

function limpiarTexto(valor) {
    return String(valor ?? '').trim() || 'No especificado';
}

function formatoFecha(valor) {
    const fecha = valor ? new Date(valor) : null;
    return fecha && !Number.isNaN(fecha.getTime())
        ? fecha.toLocaleString('es-MX')
        : 'No especificada';
}

function formatoMonto(valor, moneda) {
    const importe = Number(valor);
    if (!Number.isFinite(importe)) return 'No especificado';
    const codigoMoneda = /^[A-Z]{3}$/.test(String(moneda || '')) ? moneda : 'MXN';
    return new Intl.NumberFormat('es-MX', { style: 'currency', currency: codigoMoneda }).format(importe);
}

function obtenerLogoSeguro(logoBase64) {
    try {
        if (typeof logoBase64 !== 'string' || !logoBase64.trim()) return null;
        const coincidencia = logoBase64.trim().match(/^data:image\/(png|jpe?g);base64,([A-Za-z0-9+/=\s]+)$/i);
        if (!coincidencia) return null;
        const buffer = Buffer.from(coincidencia[2].replace(/\s/g, ''), 'base64');
        const esPng = coincidencia[1].toLowerCase() === 'png'
            && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
        const esJpeg = /^jpe?g$/i.test(coincidencia[1])
            && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
        return buffer.length > 0 && (esPng || esJpeg) ? buffer : null;
    } catch (error) {
        return null;
    }
}

function generarBufferPdf({ empresa, logo, poliza, flotilla, tipo, endoso, unidades, usuarioNombre }) {
    return new Promise((resolve, reject) => {
        const doc = new PDFDocument({ size: 'LETTER', margins: { top: 150, bottom: 70, left: 36, right: 36 } });
        const chunks = [];
        const dibujarPie = () => {
            const cursorY = doc.y;
            doc.save();
            doc.font('Helvetica').fontSize(8).fillColor('#555555')
                .text(PIE, 36, doc.page.height - 90, { width: doc.page.width - 72, align: 'center' });
            doc.restore();
            doc.y = cursorY;
        };
        const dibujarEncabezado = () => {
            doc.save();
            if (logo) {
                try {
                    doc.image(logo, 36, 28, { fit: [70, 55] });
                } catch (error) {
                    // El logo no debe impedir la generación del comprobante.
                }
            }
            doc.font('Helvetica-Bold').fontSize(11).fillColor('#1f2937')
                .text(limpiarTexto(empresa?.nombre), 118, 30, { width: 430 });
            const datosEmpresa = [
                empresa?.rfc && `RFC: ${empresa.rfc}`,
                empresa?.direccion,
                empresa?.telefono && `Tel: ${empresa.telefono}`,
                empresa?.email
            ].filter(Boolean);
            doc.font('Helvetica').fontSize(8).fillColor('#4b5563')
                .text(datosEmpresa.join(' · ') || 'Datos de empresa no disponibles', 118, 48, { width: 430 });
            doc.moveTo(36, 91).lineTo(doc.page.width - 36, 91).strokeColor('#d1d5db').stroke();
            doc.font('Helvetica-Bold').fontSize(13).fillColor('#111827')
                .text(TITULO, 36, 103, { width: doc.page.width - 72, align: 'center' });
            doc.restore();
            doc.y = 145;
        };
        const espacio = alto => {
            if (doc.y + alto > doc.page.height - 65) doc.addPage();
        };
        const agregarCampo = (etiqueta, valor) => {
            const texto = `${etiqueta}: ${limpiarTexto(valor)}`;
            const alto = doc.heightOfString(texto, { width: doc.page.width - 72 }) + 7;
            espacio(alto);
            doc.font('Helvetica').fontSize(9).fillColor('#111827').text(texto, 36, doc.y, {
                width: doc.page.width - 72
            });
            doc.moveDown(0.35);
        };
        const agregarSeccion = titulo => {
            espacio(26);
            doc.moveDown(0.6);
            doc.font('Helvetica-Bold').fontSize(10).fillColor('#1d4ed8').text(titulo, 36);
            doc.moveDown(0.3);
        };
        const encabezadoTabla = y => {
            const columnas = [
                { texto: 'Inciso', x: 36, ancho: 52 },
                { texto: 'Vehículo', x: 88, ancho: 150 },
                { texto: 'Placas', x: 238, ancho: 90 },
                { texto: 'Serie', x: 328, ancho: 145 },
                { texto: 'Prima total', x: 473, ancho: 103 }
            ];
            doc.save();
            doc.rect(36, y, 540, 20).fill('#e5e7eb');
            doc.font('Helvetica-Bold').fontSize(8).fillColor('#111827');
            columnas.forEach(columna => doc.text(columna.texto, columna.x + 3, y + 6, {
                width: columna.ancho - 6,
                lineBreak: false
            }));
            doc.restore();
            return y + 20;
        };

        doc.on('data', chunk => chunks.push(chunk));
        doc.on('error', reject);
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.on('pageAdded', () => {
            dibujarEncabezado();
            dibujarPie();
        });
        dibujarEncabezado();
        dibujarPie();

        try {
            agregarCampo('Cliente', poliza.cliente);
            if (flotilla?.nombre) agregarCampo('Flotilla', flotilla.nombre);
            agregarCampo('Número de póliza', poliza.numeroPoliza);
            agregarCampo('Vigencia', `${formatoFecha(poliza.fechas?.inicio)} - ${formatoFecha(poliza.fechas?.vencimiento)}`);
            agregarCampo('Fecha y hora de registro', formatoFecha(endoso?.fechaEmision || endoso?.fecha || new Date()));
            agregarCampo('Registrado por', usuarioNombre);

            if (tipo === 'endoso') {
                agregarSeccion('Datos del endoso');
                agregarCampo('Folio', endoso.numeroRecibo);
                agregarCampo('Concepto / periodo', endoso.periodoCobertura);
                agregarCampo('Prima total', formatoMonto(endoso.montoRecibo, poliza.moneda));
                agregarCampo('Prima neta', formatoMonto(endoso.montoPagoNeto, poliza.moneda));
                agregarCampo('Vencimiento', formatoFecha(endoso.fechaVencimientoRecibo));
                if (endoso.folioAseguradora) agregarCampo('Folio de aseguradora', endoso.folioAseguradora);
                if (endoso.motivo) agregarCampo('Motivo', endoso.motivo);
                if (endoso.notas) agregarCampo('Notas', endoso.notas);
            } else if (tipo === 'alta' || tipo === 'baja') {
                const movimiento = endoso.movimientoUnidad || {};
                const unidad = endoso.unidad || {};
                agregarSeccion(`Movimiento de unidad · ${tipo.toUpperCase()}`);
                agregarCampo('Folio', endoso.numeroRecibo);
                agregarCampo('Tipo', movimiento.tipo || tipo.toUpperCase());
                agregarCampo('Fecha efectiva', formatoFecha(movimiento.fechaEfecto));
                for (const [etiqueta, valor] of [
                    ['Inciso', movimiento.inciso || unidad.inciso],
                    ['Vehículo', movimiento.vehiculo || unidad.vehiculo],
                    ['Placas', movimiento.placas || unidad.placas],
                    ['Serie', movimiento.serie || unidad.serie],
                    ['Motor', movimiento.motor || unidad.motor],
                    ['Modelo', movimiento.modelo || unidad.modelo]
                ]) {
                    if (valor) agregarCampo(etiqueta, valor);
                }
                agregarCampo('Prima neta unidad', formatoMonto(movimiento.primaNetaUnidad, poliza.moneda));
                agregarCampo('Derecho / expedición', formatoMonto(movimiento.derechoUnidad, poliza.moneda));
                agregarCampo('Ajuste', formatoMonto(movimiento.montoAjuste, poliza.moneda));
                agregarCampo('Prima global antes', formatoMonto(movimiento.primaTotalAntes, poliza.moneda));
                agregarCampo('Prima global después', formatoMonto(movimiento.primaTotalDespues, poliza.moneda));
                if (movimiento.folioAseguradora) agregarCampo('Folio de aseguradora', movimiento.folioAseguradora);
                if (movimiento.motivo) agregarCampo('Motivo', movimiento.motivo);
                if (movimiento.notas) agregarCampo('Notas', movimiento.notas);
            } else if (tipo === 'alta_masiva') {
                agregarSeccion('Unidades importadas');
                let y = encabezadoTabla(doc.y);
                let totalPrima = 0;
                let totalPrimaNeta = 0;
                (unidades || []).forEach(unidad => {
                    const prima = Number(unidad.primaTotal ?? unidad.primaNeta) || 0;
                    totalPrima += prima;
                    totalPrimaNeta += Number(unidad.primaNeta) || 0;
                    if (y + 22 > doc.page.height - 65) {
                        doc.addPage();
                        y = encabezadoTabla(doc.y);
                    }
                    const columnas = [
                        { texto: unidad.inciso, x: 36, ancho: 52 },
                        { texto: unidad.vehiculo, x: 88, ancho: 150 },
                        { texto: unidad.placas, x: 238, ancho: 90 },
                        { texto: unidad.serie, x: 328, ancho: 145 },
                        { texto: formatoMonto(prima, poliza.moneda), x: 473, ancho: 103 }
                    ];
                    doc.font('Helvetica').fontSize(7).fillColor('#111827');
                    columnas.forEach(columna => doc.text(limpiarTexto(columna.texto), columna.x + 3, y + 5, {
                        width: columna.ancho - 6,
                        height: 12,
                        ellipsis: true,
                        lineBreak: false
                    }));
                    y += 18;
                });
                doc.y = y + 6;
                agregarCampo('Unidades importadas', (unidades || []).length);
                agregarCampo('Prima neta total de las unidades', formatoMonto(totalPrimaNeta, poliza.moneda));
                agregarCampo('Prima total de las unidades', formatoMonto(totalPrima, poliza.moneda));
            }
            doc.end();
        } catch (error) {
            doc.destroy(error);
            reject(error);
        }
    });
}

async function generarPdfMovimiento({ poliza, tipo, endoso, unidades = [], usuarioNombre }) {
    const empresaId = poliza?.empresaId;
    const clienteId = poliza?.clienteId?._id || poliza?.clienteId;
    const flotillaId = poliza?.flotillaId?._id || poliza?.flotillaId;
    const [empresa, configuracion, flotilla] = await Promise.all([
        Empresa.findById(empresaId).select('nombre rfc direccion telefono email').lean(),
        Configuracion.findOne({ empresaId }).select('logoBase64').lean(),
        flotillaId
            ? Flotilla.findOne({
                _id: flotillaId,
                empresaId,
                clienteId,
                deletedAt: null
            }).select('nombre').lean()
            : Promise.resolve(null)
    ]);
    return generarBufferPdf({
        empresa,
        logo: obtenerLogoSeguro(configuracion?.logoBase64),
        poliza,
        flotilla,
        tipo,
        endoso,
        unidades,
        usuarioNombre
    });
}

module.exports = { generarPdfMovimiento };
