const { GoogleGenAI, Type } = require('@google/genai');
const { PDFParse } = require('pdf-parse');

const responseSchema = {
    type: Type.OBJECT,
    properties: {
        aseguradora: { type: Type.STRING },
        numeroPoliza: { type: Type.STRING },
        clienteNombre: { type: Type.STRING },
        rfc: { type: Type.STRING },
        inicioVigencia: { type: Type.STRING },
        finVigencia: { type: Type.STRING },
        formaPago: { type: Type.STRING },
        moneda: { type: Type.STRING },
        primaNeta: { type: Type.NUMBER },
        otrosDescuentos: { type: Type.NUMBER },
        derechoPoliza: { type: Type.NUMBER },
        recargos: { type: Type.NUMBER },
        iva: { type: Type.NUMBER },
        primaTotal: { type: Type.NUMBER },
        esFlotilla: { type: Type.BOOLEAN },
        vehiculo: { type: Type.STRING },
        serie: { type: Type.STRING },
        motor: { type: Type.STRING },
        placas: { type: Type.STRING },
        modelo: { type: Type.STRING },
        unidadesFlotilla: {
            type: Type.ARRAY,
            items: {
                type: Type.OBJECT,
                properties: {
                    inciso: { type: Type.STRING },
                    vehiculo: { type: Type.STRING },
                    serie: { type: Type.STRING },
                    motor: { type: Type.STRING },
                    placas: { type: Type.STRING },
                    modelo: { type: Type.STRING },
                    primaNeta: { type: Type.NUMBER },
                    primaTotal: { type: Type.NUMBER },
                    otrosDescuentos: { type: Type.NUMBER },
                    financiamiento: { type: Type.NUMBER },
                    gastosExpedicion: { type: Type.NUMBER },
                    iva: { type: Type.NUMBER }
                },
                required: ['inciso', 'vehiculo', 'serie', 'motor', 'placas', 'primaNeta', 'primaTotal']
            }
        }
    },
    required: [
        'aseguradora', 'numeroPoliza', 'clienteNombre', 'rfc', 'inicioVigencia',
        'finVigencia', 'formaPago', 'moneda', 'primaNeta', 'derechoPoliza',
        'recargos', 'iva', 'primaTotal', 'esFlotilla', 'vehiculo', 'serie',
        'motor', 'placas', 'modelo', 'unidadesFlotilla'
    ]
};

const textValue = value => typeof value === 'string' ? value.trim() : '';
const amountValue = value => Number.isFinite(Number(value)) ? Number(value) : 0;
const dateValue = value => /^\d{4}-\d{2}-\d{2}$/.test(textValue(value)) ? textValue(value) : '';
const normalizePdfText = value => String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u200B-\u200F\uFEFF]/g, '');

const chubbFieldLabels = /(?:DESCRIPCION(?:\s+DEL)?\s+VEHICULO|VEHICULO|MARCA|SUBMARCA|TIPO|MODELO|A[NÑ]O\s+MODELO|NUM(?:ERO)?\.?\s+DE\s+SERIE|SERIE|VIN|NUM(?:ERO)?\.?\s+DE\s+MOTOR|MOTOR|PLACAS|MATRICULA|ASEGURADO|CONTRATANTE|RFC|FORMA\s+DE\s+PAGO|PRIMA\s+NETA|OTROS\s+DESCUENTOS|FINANCIAMIENTO|GASTOS\s+DE\s+EXPEDICION|I\.?V\.?A\.?|PRIMA\s+TOTAL|CARATULA|PAGINA\s+\d+\s+DE\s+\d+)/i;

function getChubbLabelValue(text, labelPattern) {
    const lines = normalizePdfText(text).replace(/\r/g, '\n').split('\n');
    for (let index = 0; index < lines.length; index++) {
        const line = lines[index];
        const match = labelPattern.exec(line);
        if (!match) continue;

        let value = line.slice(match.index + match[0].length).replace(/^[\s:=#-]+/, '');
        if (!value && lines[index + 1] && !chubbFieldLabels.test(lines[index + 1])) {
            value = lines[index + 1].trim();
        }
        const nextLabel = chubbFieldLabels.exec(value);
        if (nextLabel) value = value.slice(0, nextLabel.index);
        value = value.replace(/^[|:,\s-]+|[|;,\s-]+$/g, '').trim();
        if (value) return value;
    }
    return '';
}

function parseChubbDate(value) {
    const match = String(value || '').match(/^(\d{1,2})\/([A-Z]{3}|\d{1,2})\/(\d{4})$/i);
    if (!match) return '';
    const months = {
        ENE: '01', FEB: '02', MAR: '03', ABR: '04', MAY: '05', JUN: '06',
        JUL: '07', AGO: '08', SEP: '09', OCT: '10', NOV: '11', DIC: '12'
    };
    const month = /^\d{1,2}$/.test(match[2])
        ? match[2].padStart(2, '0')
        : months[match[2].toUpperCase()];
    if (!month) return '';
    const day = match[1].padStart(2, '0');
    const year = Number(match[3]);
    const parsed = new Date(Date.UTC(year, Number(month) - 1, Number(day)));
    if (parsed.getUTCFullYear() !== year
        || parsed.getUTCMonth() !== Number(month) - 1
        || parsed.getUTCDate() !== Number(day)) return '';
    return `${match[3]}-${month}-${day}`;
}

function chubbMoneyValue(raw, numeroPolizaDigitos) {
    let value = String(raw || '');
    if (numeroPolizaDigitos && value.startsWith(numeroPolizaDigitos)) {
        const withoutPolicyNumber = value.slice(numeroPolizaDigitos.length);
        if (/^-?\d[\d,]*\.\d{2}$/.test(withoutPolicyNumber)) {
            value = withoutPolicyNumber;
        }
    }
    if (!/^-?\d[\d,]*\.\d{2}$/.test(value)) return null;
    const amount = Number(value.replace(/,/g, ''));
    return Number.isFinite(amount) ? amount : null;
}

function parseChubbFinancialBreakdown(text, numeroPolizaDigitos) {
    const compactText = normalizePdfText(text).replace(/\s+/g, '');
    const amounts = [...compactText.matchAll(/-?\d[\d,]*\.\d{2}/g)]
        .map(match => chubbMoneyValue(match[0], numeroPolizaDigitos));
    let best = null;
    let bestDifference = Infinity;
    for (let index = 0; index <= amounts.length - 6; index++) {
        const values = amounts.slice(index, index + 6);
        if (values.some(value => value === null)) continue;
        const [primaNeta, otrosDescuentos, financiamiento, gastosExpedicion, iva, primaTotal] = values;
        const difference = Math.abs(
            primaNeta - otrosDescuentos + financiamiento + gastosExpedicion + iva - primaTotal
        );
        if (difference < bestDifference) {
            bestDifference = difference;
            best = {
                primaNeta,
                otrosDescuentos,
                financiamiento,
                gastosExpedicion,
                iva,
                primaTotal
            };
        }
    }
    return bestDifference <= 0.03 ? best : null;
}

function parseChubbCoverPage(pageText) {
    const compactText = normalizePdfText(pageText).toUpperCase().replace(/\s+/g, '');
    const policyMatch = compactText.match(/AN(\d{8})/);
    if (!policyMatch) return null;
    const afterPolicy = compactText.slice(policyMatch.index + policyMatch[0].length);
    const datePattern = /\d{1,2}\/(?:[A-Z]{3}|\d{1,2})\/\d{4}/;
    const firstDateMatch = datePattern.exec(afterPolicy);
    if (!firstDateMatch) return null;
    const incisoMatch = afterPolicy.slice(0, firstDateMatch.index).match(/(\d{1,3})$/);
    const secondDateMatch = datePattern.exec(
        afterPolicy.slice(firstDateMatch.index + firstDateMatch[0].length)
    );
    if (!incisoMatch || !secondDateMatch) return null;

    const numeroPoliza = `AN${policyMatch[1]}`;
    const importes = parseChubbFinancialBreakdown(pageText, policyMatch[1]);
    if (!importes) return null;

    const serie = getChubbLabelValue(
        pageText,
        /(?:NUM(?:ERO)?\.?\s+DE\s+SERIE|SERIE|VIN)\s*[:#-]?/i
    ) || normalizePdfText(pageText).replace(/\s+/g, '').match(/[A-HJ-NPR-Z0-9]{17}/)?.[0] || '';
    const modelo = getChubbLabelValue(pageText, /(?:A[NÑ]O\s+MODELO|MODELO)\s*[:#-]?/i);
    const descripcion = getChubbLabelValue(
        pageText,
        /(?:DESCRIPCION(?:\s+DEL)?\s+VEHICULO|VEHICULO)\s*[:#-]?/i
    );
    const marca = getChubbLabelValue(pageText, /MARCA\s*[:#-]?/i);
    const submarca = getChubbLabelValue(pageText, /SUBMARCA\s*[:#-]?/i);
    const tipo = getChubbLabelValue(pageText, /TIPO\s*[:#-]?/i);
    const vehiculo = descripcion || [marca, submarca, tipo, modelo].filter(Boolean).join(' ');
    const formaPago = getChubbLabelValue(pageText, /FORMA\s+DE\s+PAGO\s*[:#-]?/i);
    const clienteNombre = getChubbLabelValue(pageText, /(?:ASEGURADO|CONTRATANTE)\s*[:#-]?/i);
    const rfc = normalizePdfText(pageText).match(/\b[A-Z&Ñ]{3,4}\d{6}[A-Z0-9]{3}\b/i)?.[0] || '';
    const placas = getChubbLabelValue(pageText, /(?:PLACAS|MATRICULA)\s*[:#-]?/i) || 'SN';
    const motor = getChubbLabelValue(
        pageText,
        /(?:NUM(?:ERO)?\.?\s+DE\s+MOTOR|MOTOR)\s*[:#-]?/i
    );

    return {
        numeroPoliza,
        inciso: incisoMatch[1],
        inicioVigencia: parseChubbDate(firstDateMatch[0]),
        finVigencia: parseChubbDate(secondDateMatch[0]),
        clienteNombre,
        rfc,
        formaPago,
        unidad: {
            inciso: incisoMatch[1],
            vehiculo,
            serie,
            motor,
            placas,
            modelo,
            primaNeta: importes.primaNeta,
            primaTotal: importes.primaTotal,
            otrosDescuentos: importes.otrosDescuentos,
            financiamiento: importes.financiamiento,
            gastosExpedicion: importes.gastosExpedicion,
            iva: importes.iva
        }
    };
}

function extractChubbFleetPages(pages) {
    const coverPages = pages.filter(page => {
        const normalized = normalizePdfText(page.text).toLowerCase().replace(/\s+/g, '');
        return normalized.includes('caratula') && normalized.includes('pagina1de2');
    });
    if (!coverPages.length) return null;

    const parsedPages = coverPages.map(page => parseChubbCoverPage(page.text));
    if (parsedPages.some(page => !page
        || !page.inicioVigencia
        || !page.finVigencia
        || !page.unidad.vehiculo)) return null;
    const incisos = new Set();
    for (const page of parsedPages) {
        const key = page.unidad.inciso.toLocaleLowerCase('es-MX');
        if (incisos.has(key)) {
            const error = new Error(`El PDF contiene más de una carátula para el inciso ${page.unidad.inciso}.`);
            error.statusCode = 422;
            throw error;
        }
        incisos.add(key);
    }

    const unidadesFlotilla = parsedPages.map(page => page.unidad);
    const suma = campo => Number(unidadesFlotilla
        .reduce((total, unidad) => total + (Number(unidad[campo]) || 0), 0)
        .toFixed(2));
    const primera = parsedPages[0];
    return {
        aseguradora: 'CHUBB',
        numeroPoliza: primera.numeroPoliza,
        clienteNombre: primera.clienteNombre,
        rfc: primera.rfc,
        inicioVigencia: primera.inicioVigencia,
        finVigencia: primera.finVigencia,
        formaPago: primera.formaPago,
        moneda: 'MXN',
        primaNeta: suma('primaNeta'),
        otrosDescuentos: suma('otrosDescuentos'),
        derechoPoliza: suma('gastosExpedicion'),
        recargos: suma('financiamiento'),
        iva: suma('iva'),
        primaTotal: suma('primaTotal'),
        esFlotilla: true,
        vehiculo: primera.unidad.vehiculo,
        serie: primera.unidad.serie,
        motor: primera.unidad.motor,
        placas: primera.unidad.placas,
        modelo: primera.unidad.modelo || '',
        unidadesFlotilla
    };
}

const paymentFrequency = value => {
    const match = textValue(value).match(/anual|contado|semestral|trimestral|mensual/i);
    return match ? match[0].toLowerCase() : 'anual';
};

function normalizeExtractedPolicy(data) {
    const units = Array.isArray(data.unidadesFlotilla) ? data.unidadesFlotilla : [];
    return {
        aseguradora: textValue(data.aseguradora),
        numeroPoliza: textValue(data.numeroPoliza),
        clienteNombre: textValue(data.clienteNombre),
        rfc: textValue(data.rfc),
        inicioVigencia: dateValue(data.inicioVigencia),
        finVigencia: dateValue(data.finVigencia),
        formaPago: textValue(data.formaPago),
        moneda: ['MXN', 'USD'].includes(textValue(data.moneda).toUpperCase())
            ? textValue(data.moneda).toUpperCase()
            : 'MXN',
        primaNeta: amountValue(data.primaNeta),
        otrosDescuentos: amountValue(data.otrosDescuentos),
        derechoPoliza: amountValue(data.derechoPoliza),
        recargos: amountValue(data.recargos),
        iva: amountValue(data.iva),
        primaTotal: amountValue(data.primaTotal),
        esFlotilla: data.esFlotilla === true || units.length > 0,
        vehiculo: textValue(data.vehiculo),
        serie: textValue(data.serie),
        motor: textValue(data.motor),
        placas: textValue(data.placas),
        modelo: textValue(data.modelo),
        unidadesFlotilla: units.map(unit => ({
            inciso: textValue(unit.inciso),
            vehiculo: textValue(unit.vehiculo),
            serie: textValue(unit.serie),
            motor: textValue(unit.motor),
            placas: textValue(unit.placas),
            modelo: textValue(unit.modelo),
            primaNeta: amountValue(unit.primaNeta),
            primaTotal: amountValue(unit.primaTotal),
            otrosDescuentos: amountValue(unit.otrosDescuentos),
            financiamiento: amountValue(unit.financiamiento),
            gastosExpedicion: amountValue(unit.gastosExpedicion),
            iva: amountValue(unit.iva)
        })),
        cliente: textValue(data.clienteNombre),
        fechaInicio: dateValue(data.inicioVigencia),
        fechaVencimiento: dateValue(data.finVigencia),
        tipoPago: paymentFrequency(data.formaPago),
        tipoSeguro: 'Vehicular',
        tipoPoliza: data.esFlotilla === true || units.length > 0 ? 'Flotilla' : 'Individual',
        inciso: textValue(units[0]?.inciso) || '1',
        paquete: '',
        conductoPago: textValue(data.formaPago),
        gastosExpedicion: amountValue(data.derechoPoliza),
        recargoPagoFraccionado: amountValue(data.recargos),
        numeroSerie: textValue(data.serie),
        descripcionVehiculo: [textValue(data.vehiculo), textValue(data.modelo)].filter(Boolean).join(' ')
    };
}

async function extraerDatosPolizaPdf(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 5 || buffer.subarray(0, 5).toString() !== '%PDF-') {
        const error = new Error('El archivo recibido no tiene una cabecera PDF válida.');
        error.statusCode = 400;
        throw error;
    }
    const parser = new PDFParse({ data: buffer });
    let textResult;
    try {
        textResult = await parser.getText();
    } finally {
        await parser.destroy();
    }
    const chubbData = extractChubbFleetPages(textResult.pages || []);
    if (chubbData) return normalizeExtractedPolicy(chubbData);

    if (!process.env.GEMINI_API_KEY) {
        const error = new Error('La extracción inteligente no está configurada: falta GEMINI_API_KEY.');
        error.statusCode = 503;
        throw error;
    }

    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
    const response = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: [{
            parts: [
                {
                    inlineData: {
                        mimeType: 'application/pdf',
                        data: buffer.toString('base64')
                    }
                },
                {
                    text: 'Extrae los datos de la póliza y el desglose de todos sus incisos. En PDFs CHUBB de renovación, revisa todas las páginas que contengan CARÁTULA y Página 1 de 2; cada una es un inciso distinto. Ignora facturas CFDI y páginas complementarias, y nunca inventes ni copies unidades de la póliza anterior. Lee el PDF visualmente aunque sea escaneado. No inventes datos: usa cadenas vacías para texto ausente y 0 para importes ausentes. Las fechas deben ser YYYY-MM-DD. Indica esFlotilla si el documento cubre varios vehículos o contiene incisos múltiples. primaTotal debe ser la suma de las primas totales por inciso; no recalcules ni dupliques impuestos o derecho de póliza.'
                }
            ]
        }],
        config: {
            responseMimeType: 'application/json',
            responseSchema
        }
    });

    if (!response.text) {
        const error = new Error('Gemini no devolvió datos estructurados para este PDF.');
        error.statusCode = 422;
        throw error;
    }
    let data;
    try {
        data = JSON.parse(response.text);
    } catch (parseError) {
        const error = new Error('Gemini devolvió una respuesta JSON inválida.');
        error.statusCode = 502;
        error.cause = parseError;
        throw error;
    }
    return normalizeExtractedPolicy(data);
}

module.exports = {
    extraerDatosPolizaPdf,
    extractChubbFleetPages,
    normalizeExtractedPolicy
};
