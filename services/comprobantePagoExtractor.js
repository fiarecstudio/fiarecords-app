const { GoogleGenAI, Type } = require('@google/genai');

const MIME_TYPES = new Set([
    'application/pdf',
    'image/jpeg',
    'image/png',
    'image/webp'
]);

const responseSchema = {
    type: Type.OBJECT,
    properties: {
        monto: { type: Type.NUMBER },
        fechaPago: { type: Type.STRING },
        referencia: { type: Type.STRING },
        metodoPago: { type: Type.STRING },
        banco: { type: Type.STRING },
        polizaDetectada: { type: Type.STRING },
        notasSugeridas: { type: Type.STRING }
    },
    required: [
        'monto',
        'fechaPago',
        'referencia',
        'metodoPago',
        'banco',
        'polizaDetectada',
        'notasSugeridas'
    ]
};

function validarArchivo(buffer, mimeType) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        throw Object.assign(new Error('El comprobante está vacío o no es válido.'), { statusCode: 400 });
    }
    if (buffer.length > 10 * 1024 * 1024) {
        throw Object.assign(new Error('El comprobante no debe exceder 10 MB.'), { statusCode: 413 });
    }
    if (!MIME_TYPES.has(mimeType)) {
        throw Object.assign(
            new Error('El comprobante debe ser PDF, JPG, PNG o WEBP.'),
            { statusCode: 415 }
        );
    }

    const valido = mimeType === 'application/pdf'
        ? buffer.subarray(0, 5).toString('ascii') === '%PDF-'
        : mimeType === 'image/jpeg'
            ? buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff
            : mimeType === 'image/png'
                ? buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
                : buffer.subarray(0, 4).toString('ascii') === 'RIFF'
                    && buffer.subarray(8, 12).toString('ascii') === 'WEBP';

    if (!valido) {
        throw Object.assign(new Error('El contenido del archivo no coincide con su tipo.'), { statusCode: 415 });
    }
}

function textoSeguro(value, maxLength) {
    return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

function normalizarMetodoPago(value) {
    const metodo = textoSeguro(value, 80)
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase();
    if (/transfer|spei|rastreo/.test(metodo)) return 'transferencia';
    if (/tarjeta|credito|debito|card/.test(metodo)) return 'tarjeta';
    if (/cheque|check/.test(metodo)) return 'cheque';
    if (/domicili|cargo automatico/.test(metodo)) return 'domiciliacion';
    if (/deposito|deposit/.test(metodo)) return 'deposito';
    if (/efectivo|cash|oxxo|tienda/.test(metodo)) return 'efectivo';
    return '';
}

function normalizarFecha(value) {
    if (typeof value !== 'string') return '';
    const fecha = value.trim();
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(fecha);
    if (!match) return '';
    const [year, month, day] = match.slice(1).map(Number);
    const parsed = new Date(Date.UTC(year, month - 1, day));
    return parsed.getUTCFullYear() === year
        && parsed.getUTCMonth() === month - 1
        && parsed.getUTCDate() === day
        ? fecha
        : '';
}

function normalizarDatosExtraidos(data) {
    const monto = Number(data?.monto);
    const metodoPago = normalizarMetodoPago(data?.metodoPago);
    const banco = textoSeguro(data?.banco, 100);
    const referencia = textoSeguro(data?.referencia, 250);
    const notasSugeridas = textoSeguro(data?.notasSugeridas, 500)
        || [
            metodoPago ? metodoPago.charAt(0).toUpperCase() + metodoPago.slice(1) : '',
            banco,
            referencia ? `Ref: ${referencia}` : ''
        ].filter(Boolean).join(' • ');

    return {
        monto: Number.isFinite(monto) && monto > 0 ? Number(monto.toFixed(2)) : 0,
        fechaPago: normalizarFecha(data?.fechaPago),
        referencia,
        metodoPago,
        banco,
        polizaDetectada: textoSeguro(data?.polizaDetectada, 120),
        notasSugeridas
    };
}

async function extraerComprobantePago(buffer, mimeType) {
    validarArchivo(buffer, mimeType);
    if (!process.env.GEMINI_API_KEY) {
        throw Object.assign(
            new Error('La extracción inteligente no está configurada: falta GEMINI_API_KEY.'),
            { statusCode: 503 }
        );
    }

    const base64 = buffer.toString('base64');
    buffer.fill(0);
    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
    let response;
    try {
        response = await ai.models.generateContent({
            model: 'gemini-2.5-flash',
            contents: [{
                parts: [
                    { inlineData: { mimeType, data: base64 } },
                    {
                        text: 'Analiza el comprobante adjunto (transferencia SPEI, depósito, ticket de tienda/OXXO, recibo de aseguradora o captura bancaria). Extrae únicamente datos visibles y devuelve JSON con monto decimal, fecha de operación en YYYY-MM-DD, referencia o clave de rastreo prioritaria, metodoPago normalizado exactamente a uno de estos valores: transferencia, tarjeta, efectivo, cheque, domiciliacion o deposito; banco/comercio emisor; numero de póliza o recibo si aparece y una nota breve. Si un dato no es legible o no aparece, usa 0 para monto y cadena vacía para texto. No inventes datos ni uses la fecha actual como fecha del pago.'
                    }
                ]
            }],
            config: {
                responseMimeType: 'application/json',
                responseSchema
            }
        });
    } catch (error) {
        throw Object.assign(
            new Error('Gemini no pudo analizar el comprobante. Intenta con una imagen o PDF más legible.'),
            { statusCode: 502, cause: error }
        );
    }

    if (!response?.text) {
        throw Object.assign(new Error('Gemini no devolvió datos estructurados del comprobante.'), {
            statusCode: 422
        });
    }

    let data;
    try {
        data = JSON.parse(response.text);
    } catch (error) {
        throw Object.assign(new Error('Gemini devolvió una respuesta JSON inválida.'), {
            statusCode: 502,
            cause: error
        });
    }
    return normalizarDatosExtraidos(data);
}

module.exports = {
    extraerComprobantePago,
    normalizarDatosExtraidos,
    normalizarMetodoPago,
    normalizarFecha,
    validarArchivo
};
