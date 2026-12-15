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
        primerPago: { type: Type.NUMBER },
        proximoPago: { type: Type.STRING },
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
        'primerPago', 'proximoPago', 'recargos', 'iva', 'primaTotal', 'esFlotilla', 'vehiculo', 'serie',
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

const chubbFieldLabels = /(?:DESCRIPCION(?:\s+DEL)?\s+VEHICULO|VEHICULO|MARCA|SUBMARCA|TIPO|MODELO|A[NÑ]O\s+MODELO|NUM(?:ERO)?\.?\s+DE\s+SERIE|SERIE|VIN|NUM(?:ERO)?\.?\s+DE\s+MOTOR|MOTOR|PLACAS|MATRICULA|ASEGURADO|CONTRATANTE|RFC|FORMA\s*DE\s*PAGO|PRIMA\s+NETA|OTROS\s+DESCUENTOS|FINANCIAMIENTO|GASTOS\s+DE\s+EXPEDICION|I\.?V\.?A\.?|PRIMA\s+TOTAL|CARATULA|PAGINA\s+\d+\s+DE\s+\d+)/i;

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
        ENE: '01', JAN: '01', FEB: '02', MAR: '03', ABR: '04', APR: '04',
        MAY: '05', JUN: '06', JUL: '07', AGO: '08', AUG: '08', SEP: '09',
        OCT: '10', NOV: '11', DIC: '12', DEC: '12'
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

function pdfDateValue(value) {
    const text = textValue(value);
    if (dateValue(text)) return text;
    const match = text.match(/^(\d{1,2})\/([A-Z]{3}|\d{1,2})\/(\d{4})$/i);
    return match ? parseChubbDate(`${match[1]}/${match[2]}/${match[3]}`) : '';
}

function parsePdfMoney(value) {
    const text = String(value || '').replace(/[^\d,.-]/g, '');
    if (!text) return null;
    const normalized = text.includes(',')
        ? text.replace(/,/g, '')
        : text;
    const amount = Number(normalized);
    return Number.isFinite(amount) ? amount : null;
}

function extractPaymentDetails(pages) {
    const allText = pages.map(page => page.text || '').join('\n');
    const normalizedText = normalizePdfText(allText);
    const frequencyMatch = normalizedText.match(/\b(contado|anual|semestral|trimestral|mensual)\b/i);
    const formaPago = frequencyMatch ? frequencyMatch[1] : '';
    const compactText = normalizedText.toUpperCase().replace(/\s+/g, '');
    const result = {};
    if (formaPago) result.formaPago = formaPago;

    const explicitFirstPayment = /(?:IMPORTE(?:DEL)?PRIMERRECIBO|PRIMER(?:PAGO|RECIBO)|1ER\.?(?:PAGO|RECIBO)|PAGOINICIAL)/g;
    const labelMatch = explicitFirstPayment.exec(compactText);
    if (labelMatch) {
        const afterLabel = compactText.slice(labelMatch.index + labelMatch[0].length, labelMatch.index + labelMatch[0].length + 80);
        const amountMatch = afterLabel.match(/-?\d[\d,]*(?:\.\d{2})?/);
        const amount = amountMatch ? parsePdfMoney(amountMatch[0]) : null;
        if (amount !== null) result.primerPago = amount;
    }

    for (const page of pages) {
        const normalizedPage = normalizePdfText(page.text || '').toUpperCase();
        const compactPage = normalizedPage.replace(/\s+/g, '');
        const primerRecibo = /(?:SERIE(?:DEL)?AVISO|AVISO)[^0-9]{0,30}1\/(?:2|4|12)|RECIBO1(?:DE|\/)(?:2|4|12)|PAGO1(?:DE|\/)(?:2|4|12)/.test(compactPage);
        if (!primerRecibo) continue;

        const totalMatch = compactPage.match(/TOTAL(?:A)?PAGAR[^0-9-]{0,12}(-?\d[\d,]*\.\d{2})/);
        const totalAviso = totalMatch
            ? parsePdfMoney(totalMatch[1])
            : parseChubbFinancialBreakdown(page.text || '', '')?.primaTotal ?? null;
        if (totalAviso !== null && result.primerPago === undefined) {
            result.primerPago = totalAviso;
        }

        const fechaMatch = compactPage.match(
            /(?:FECHALIMITE(?:DEPAGO)?|FECHALIMITEPAGO|FECHAVENCIMIENTO)[^0-9]{0,12}(\d{1,2}\/[A-Z]{3}\/\d{4}|\d{4}-\d{2}-\d{2})/
        );
        if (fechaMatch) result.proximoPago = pdfDateValue(fechaMatch[1]);
        if (result.primerPago !== undefined && result.proximoPago) break;
    }
    return result;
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
    const formaPago = getChubbLabelValue(pageText, /FORMA\s*DE\s*PAGO\s*[:#-]?/i);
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
    const unidadIndividual = units.length === 1 ? units[0] : null;
    const esFlotilla = units.length > 1 || (units.length === 0 && data.esFlotilla === true);
    const aseguradora = textValue(data.aseguradora);
    const numeroPoliza = textValue(data.numeroPoliza);
    const clienteNombre = textValue(data.clienteNombre);
    const rfc = textValue(data.rfc);
    const formaPago = textValue(data.formaPago);
    const tipoPago = paymentFrequency(formaPago || data.tipoPago);
    const vehiculo = textValue(data.vehiculo) || textValue(unidadIndividual?.vehiculo);
    const serie = textValue(data.serie) || textValue(data.numeroSerie) || textValue(unidadIndividual?.serie);
    const motor = textValue(data.motor) || textValue(unidadIndividual?.motor);
    const placas = textValue(data.placas) || textValue(unidadIndividual?.placas);
    const modelo = textValue(data.modelo) || textValue(unidadIndividual?.modelo);
    const primaNeta = amountValue(data.primaNeta) || amountValue(unidadIndividual?.primaNeta);
    const primaTotal = amountValue(data.primaTotal) || amountValue(unidadIndividual?.primaTotal);
    const primerPagoExtraido = amountValue(data.primerPago);
    const primerPago = primerPagoExtraido > 0
        ? primerPagoExtraido
        : ['anual', 'contado'].includes(tipoPago) ? primaTotal : 0;
    const proximoPago = pdfDateValue(data.proximoPago);
    return {
        aseguradora,
        numeroPoliza,
        clienteNombre,
        rfc,
        inicioVigencia: dateValue(data.inicioVigencia),
        finVigencia: dateValue(data.finVigencia),
        formaPago,
        moneda: ['MXN', 'USD'].includes(textValue(data.moneda).toUpperCase())
            ? textValue(data.moneda).toUpperCase()
            : 'MXN',
        primaNeta,
        primerPago,
        proximoPago,
        otrosDescuentos: amountValue(data.otrosDescuentos),
        derechoPoliza: amountValue(data.derechoPoliza),
        recargos: amountValue(data.recargos),
        iva: amountValue(data.iva),
        primaTotal,
        esFlotilla,
        vehiculo,
        serie,
        motor,
        placas,
        modelo,
        unidadesFlotilla: esFlotilla ? units.map(unit => ({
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
        })) : [],
        cliente: clienteNombre,
        fechaInicio: dateValue(data.inicioVigencia),
        fechaVencimiento: dateValue(data.finVigencia),
        tipoPago,
        tipoSeguro: 'Vehicular',
        tipoPoliza: esFlotilla ? 'Flotilla' : 'Individual',
        inciso: textValue(unidadIndividual?.inciso) || textValue(units[0]?.inciso) || textValue(data.inciso) || '1',
        paquete: '',
        conductoPago: formaPago,
        gastosExpedicion: amountValue(data.derechoPoliza),
        recargoPagoFraccionado: amountValue(data.recargos),
        numeroSerie: serie,
        descripcionVehiculo: [vehiculo, modelo].filter(Boolean).join(' ')
    };
}

const geminiFallbackModels = ['gemini-2.5-flash', 'gemini-3.5-flash-lite', 'gemini-2.5-pro'];
const retiredGeminiModels = new Set(['gemini-2.5-flash-lite', 'gemini-2.0-flash']);
const geminiRetryDelays = [800, 1200];
const pdfPolicyFieldLabels = /(?:ASEGURADORA|COMPANIA|NUM(?:ERO)?\.?\s+DE\s+POLIZA|POLIZA|ASEGURADO|CONTRATANTE|NOMBRE|RFC|INICIO\s+(?:DE\s+)?VIGENCIA|VIGENCIA\s+(?:DESDE|INICIO)|FIN\s+(?:DE\s+)?VIGENCIA|VIGENCIA\s+(?:HASTA|FIN)|FORMA\s+DE\s+PAGO|PRIMA\s+NETA|PRIMA\s+TOTAL|DERECHO\s+(?:DE\s+)?POLIZA|GASTOS\s+DE\s+EXPEDICION|RECARGOS|FINANCIAMIENTO|I\.?V\.?A\.?|MONEDA|DESCRIPCION\s+(?:DEL\s+)?VEHICULO|VEHICULO|MARCA|MODELO|NUM(?:ERO)?\.?\s+DE\s+SERIE|SERIE|VIN|NUM(?:ERO)?\.?\s+DE\s+MOTOR|MOTOR|PLACAS|MATRICULA)/i;

function getLabeledPdfValue(lines, labelPattern) {
    for (let index = 0; index < lines.length; index++) {
        const line = lines[index];
        const match = labelPattern.exec(line);
        if (!match) continue;

        let value = line.slice(match.index + match[0].length).replace(/^[\s:=#-]+/, '');
        if (!value && lines[index + 1] && !pdfPolicyFieldLabels.test(lines[index + 1])) {
            value = lines[index + 1].trim();
        }
        const nextLabel = pdfPolicyFieldLabels.exec(value);
        if (nextLabel) value = value.slice(0, nextLabel.index);
        value = value.replace(/^[|:,\s-]+|[|;,\s-]+$/g, '').trim();
        if (value) return value;
    }
    return '';
}

function extractTextPolicyData(pages, paymentDetails = extractPaymentDetails(pages)) {
    const text = pages.map(page => page.text || '').join('\n');
    const lines = normalizePdfText(text).replace(/\r/g, '\n').split('\n');
    const labeledValue = pattern => getLabeledPdfValue(lines, pattern);
    const dateValueFromText = value => {
        const match = value.match(/\b(?:\d{4}-\d{2}-\d{2}|\d{1,2}\/(?:[A-Z]{3}|\d{1,2})\/\d{4})\b/i);
        return match ? pdfDateValue(match[0]) : '';
    };
    const amountValueFromText = value => {
        const match = value.match(/-?\d[\d,.]*(?:\.\d{2})?/);
        return match ? parsePdfMoney(match[0]) : 0;
    };
    const policyNumber = labeledValue(/(?:NUM(?:ERO)?\.?\s+DE\s+POLIZA|POLIZA)\s*(?:NO\.?|N[ÚU]M(?:ERO)?\.?)?/i)
        .match(/[A-Z0-9][A-Z0-9./-]*/i)?.[0] || '';
    const rfcValue = labeledValue(/\bRFC\b/i).match(/[A-Z&Ñ]{3,4}\d{6}[A-Z0-9]{3}/i)?.[0] || '';
    const currencyValue = labeledValue(/\bMONEDA\b/i).match(/\b(?:MXN|USD)\b/i)?.[0].toUpperCase() || '';
    const result = {
        ...paymentDetails,
        aseguradora: labeledValue(/\b(?:ASEGURADORA|COMPANIA)\b/i).split(/\s{2,}/)[0],
        numeroPoliza: policyNumber,
        clienteNombre: labeledValue(/\b(?:ASEGURADO|CONTRATANTE|NOMBRE)\b/i),
        rfc: rfcValue,
        inicioVigencia: dateValueFromText(labeledValue(/\b(?:INICIO\s+(?:DE\s+)?VIGENCIA|VIGENCIA\s+(?:DESDE|INICIO))\b/i)),
        finVigencia: dateValueFromText(labeledValue(/\b(?:FIN\s+(?:DE\s+)?VIGENCIA|VIGENCIA\s+(?:HASTA|FIN))\b/i)),
        formaPago: labeledValue(/\bFORMA\s+DE\s+PAGO\b/i) || paymentDetails.formaPago || '',
        moneda: currencyValue,
        primaNeta: amountValueFromText(labeledValue(/\bPRIMA\s+NETA\b/i)),
        derechoPoliza: amountValueFromText(labeledValue(/\b(?:DERECHO\s+(?:DE\s+)?POLIZA|GASTOS\s+DE\s+EXPEDICION)\b/i)),
        recargos: amountValueFromText(labeledValue(/\b(?:RECARGOS|FINANCIAMIENTO)\b/i)),
        iva: amountValueFromText(labeledValue(/\bI\.?V\.?A\.?\b/i)),
        primaTotal: amountValueFromText(labeledValue(/\bPRIMA\s+TOTAL\b/i)),
        vehiculo: labeledValue(/\b(?:DESCRIPCION\s+(?:DEL\s+)?VEHICULO|VEHICULO|MARCA)\b/i),
        serie: labeledValue(/\b(?:NUM(?:ERO)?\.?\s+DE\s+SERIE|SERIE|VIN)\b/i).match(/[A-Z0-9-]{6,}/i)?.[0] || '',
        motor: labeledValue(/\b(?:NUM(?:ERO)?\.?\s+DE\s+MOTOR|MOTOR)\b/i),
        placas: labeledValue(/\b(?:PLACAS|MATRICULA)\b/i),
        modelo: labeledValue(/\bMODELO\b/i)
    };
    const hasUsefulData = Object.values(result).some(value =>
        typeof value === 'string' ? Boolean(value.trim()) : Number.isFinite(value) && value > 0
    );
    return hasUsefulData ? result : null;
}

function isTransientGeminiError(error) {
    const parts = [];
    let current = error;
    while (current && !parts.includes(current)) {
        parts.push(current);
        current = current.cause;
    }
    const statuses = parts.flatMap(part => [part.status, part.statusCode, part.code, part.response?.status]
        .map(value => Number(value)));
    if (statuses.some(status => status === 404 || status === 429 || status === 503)) return true;

    const details = parts.map(part => [part.code, part.status, part.statusCode, part.message]
        .filter(Boolean)
        .map(value => String(value))
        .join(' ')).join(' ');
    return /\b(?:429|RESOURCE_EXHAUSTED|503|UNAVAILABLE)\b/i.test(details)
        || /\b(?:404|NOT_FOUND)\b|no longer available|\bis not found\b/i.test(details)
        || /high\s+demand/i.test(details)
        || /\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|fetch failed|network error|network request failed|socket hang up|timed out)\b/i.test(details);
}

function isGeminiUnavailableError(error) {
    const details = [error?.status, error?.statusCode, error?.code, error?.message]
        .filter(Boolean)
        .map(value => String(value))
        .join(' ');
    return /\b(?:404|503)\b|\b(?:NOT_FOUND|UNAVAILABLE)\b|no longer available|\bis not found\b|high\s+demand/i.test(details);
}

function getGeminiModels() {
    return [...new Set([process.env.GEMINI_MODEL, ...geminiFallbackModels]
        .map(model => model?.trim())
        .filter(model => model && !retiredGeminiModels.has(model)))];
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
    const paymentDetails = extractPaymentDetails(textResult.pages || []);
    const chubbData = extractChubbFleetPages(textResult.pages || []);
    if (chubbData) return normalizeExtractedPolicy({ ...chubbData, ...paymentDetails });

    if (!process.env.GEMINI_API_KEY) {
        const error = new Error('La extracción inteligente no está configurada: falta GEMINI_API_KEY.');
        error.statusCode = 503;
        throw error;
    }

    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
    const contents = [{
        parts: [
            {
                inlineData: {
                    mimeType: 'application/pdf',
                    data: buffer.toString('base64')
                }
            },
            {
                text: 'Extrae los datos de la póliza y el desglose de todos sus incisos. En PDFs CHUBB de renovación, revisa todas las páginas que contengan CARÁTULA y Página 1 de 2; cada una es un inciso distinto. Ignora facturas CFDI y páginas complementarias, y nunca inventes ni copies unidades de la póliza anterior. Lee el PDF visualmente aunque sea escaneado. Extrae formaPago como Contado, Anual, Semestral, Trimestral o Mensual; primerPago desde Primer pago/Primer recibo/1er pago/Pago inicial o desde el total a pagar del aviso/recibo 1/N; y proximoPago desde la fecha límite del recibo inicial. Si la forma es Contado o Anual y no hay importe inicial distinto, usa primaTotal. No inventes datos: usa cadenas vacías para texto ausente y 0 para importes ausentes. Las fechas deben ser YYYY-MM-DD. Solo marca esFlotilla y devuelve unidadesFlotilla cuando existan dos o más unidades; con una unidad devuelve sus datos en los campos principales y unidadesFlotilla vacío. primaTotal debe ser la suma de las primas totales por inciso; no recalcules ni dupliques impuestos o derecho de póliza.'
            }
        ]
    }];
    let response;
    let lastTransientError;
    const models = getGeminiModels();
    for (let index = 0; index < models.length; index++) {
        try {
            response = await ai.models.generateContent({
                model: models[index],
                contents,
                config: {
                    responseMimeType: 'application/json',
                    responseSchema
                }
            });
            break;
        } catch (error) {
            if (!isTransientGeminiError(error)) throw error;
            lastTransientError = error;
            if (index < models.length - 1 && !isGeminiUnavailableError(error)) {
                await new Promise(resolve => setTimeout(resolve, geminiRetryDelays[Math.min(index, geminiRetryDelays.length - 1)]));
            }
        }
    }

    if (!response) {
        const localData = extractTextPolicyData(textResult.pages || [], paymentDetails);
        if (localData) return normalizeExtractedPolicy(localData);

        const error = new Error('El servicio de lectura con IA está saturado temporalmente. Intenta de nuevo en unos segundos.');
        error.statusCode = 503;
        error.code = 'GEMINI_TEMPORARILY_SATURATED';
        error.cause = lastTransientError;
        throw error;
    }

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
    return normalizeExtractedPolicy({ ...data, ...paymentDetails });
}

module.exports = {
    extraerDatosPolizaPdf,
    extractChubbFleetPages,
    normalizeExtractedPolicy,
    extractPaymentDetails
};
