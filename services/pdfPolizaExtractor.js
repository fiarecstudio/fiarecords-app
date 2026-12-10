const { GoogleGenAI, Type } = require('@google/genai');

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
                    primaNeta: { type: Type.NUMBER },
                    primaTotal: { type: Type.NUMBER }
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
            primaNeta: amountValue(unit.primaNeta),
            primaTotal: amountValue(unit.primaTotal)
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
                    text: 'Extrae los datos de la póliza y el desglose de todos sus incisos. Lee el PDF visualmente aunque sea escaneado. No inventes datos: usa cadenas vacías para texto ausente y 0 para importes ausentes. Las fechas deben ser YYYY-MM-DD. Indica esFlotilla si el documento cubre varios vehículos o contiene incisos múltiples. primaTotal debe ser el total indicado por la aseguradora; no recalcules ni dupliques impuestos o derecho de póliza.'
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

module.exports = { extraerDatosPolizaPdf };
