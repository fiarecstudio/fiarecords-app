const { Readable } = require('stream');
const { getDriveClient } = require('../utils/googleDrive');

const FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder';

function escaparValorQueryDrive(valor) {
    return String(valor).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

async function buscarOCrearCarpeta(nombre, parentId = null) {
    const drive = await getDriveClient();
    const nombreEscapado = escaparValorQueryDrive(nombre);
    const padre = parentId || 'root';
    const response = await drive.files.list({
        q: `name = '${nombreEscapado}' and mimeType = '${FOLDER_MIME_TYPE}' and trashed = false and '${padre}' in parents`,
        spaces: 'drive',
        pageSize: 100,
        fields: 'files(id, name)',
        supportsAllDrives: true,
        includeItemsFromAllDrives: true
    });

    if (response.data.files?.length) return response.data.files[0].id;

    const folder = await drive.files.create({
        requestBody: {
            name: nombre,
            mimeType: FOLDER_MIME_TYPE,
            parents: [parentId || 'root']
        },
        fields: 'id',
        supportsAllDrives: true
    });
    return folder.data.id;
}

async function reutilizarCarpeta(folderId, parentId) {
    if (!folderId) return null;
    const drive = await getDriveClient();
    try {
        const response = await drive.files.get({
            fileId: folderId,
            fields: 'id, mimeType, parents, trashed',
            supportsAllDrives: true
        });
        const folder = response.data;
        const parent = parentId || 'root';
        return folder.mimeType === FOLDER_MIME_TYPE
            && folder.trashed !== true
            && (folder.parents || []).includes(parent)
            ? folder.id
            : null;
    } catch (error) {
        if (error.code === 404 || error.response?.status === 404) return null;
        throw error;
    }
}

async function renombrarCarpetaSiNecesario(folderId, nombre) {
    const drive = await getDriveClient();
    const actual = await drive.files.get({
        fileId: folderId,
        fields: 'id, name',
        supportsAllDrives: true
    });
    if (actual.data.name !== nombre) {
        await drive.files.update({
            fileId: folderId,
            requestBody: { name: nombre },
            fields: 'id, name',
            supportsAllDrives: true
        });
    }
}

async function asegurarCarpetasPoliza({
    nombreEmpresa,
    nombreCliente,
    numeroPoliza,
    fechaInicio,
    fechaFin,
    empresaId,
    clienteId,
    polizaId,
    driveEmpresaFolderId,
    driveClienteFolderId,
    drivePolizaFolderId,
    flotillaNombre,
    driveFlotillaFolderId
}) {
    const rootFolderId = String(process.env.GOOGLE_ROOT_FOLDER_ID || '').trim() || null;
    const nombreEmpresaSeguro = String(nombreEmpresa || '').trim() || `Empresa_${empresaId}`;
    const nombreClienteSeguro = String(nombreCliente || '').trim() || `Cliente_${clienteId || polizaId}`;
    const anioInicio = fechaInicio ? new Date(fechaInicio).getUTCFullYear() : NaN;
    const anioFin = fechaFin ? new Date(fechaFin).getUTCFullYear() : NaN;
    const vigenciaValida = Number.isFinite(anioInicio) && Number.isFinite(anioFin);
    const etiquetaVigencia = vigenciaValida ? ` (${anioInicio}-${anioFin})` : '';
    const nombrePolizaSeguro = `${String(numeroPoliza || '').trim() || `Poliza_${polizaId}`}${etiquetaVigencia}`;

    const empresaExistente = await reutilizarCarpeta(driveEmpresaFolderId, rootFolderId);
    const empresaFolderId = empresaExistente
        || await buscarOCrearCarpeta(nombreEmpresaSeguro, rootFolderId);
    const clienteExistente = await reutilizarCarpeta(driveClienteFolderId, empresaFolderId);
    const clienteFolderId = clienteExistente
        || await buscarOCrearCarpeta(nombreClienteSeguro, empresaFolderId);
    let carpetaContenedoraPolizaId = clienteFolderId;
    let flotillaFolderId = null;
    if (String(flotillaNombre || '').trim()) {
        const flotillasFolderId = await buscarOCrearCarpeta('Flotillas', clienteFolderId);
        const flotillaExistente = await reutilizarCarpeta(driveFlotillaFolderId, flotillasFolderId);
        flotillaFolderId = flotillaExistente
            || await buscarOCrearCarpeta(String(flotillaNombre).trim(), flotillasFolderId);
        if (flotillaExistente) {
            await renombrarCarpetaSiNecesario(flotillaFolderId, String(flotillaNombre).trim());
        }
        carpetaContenedoraPolizaId = flotillaFolderId;
    }
    const polizaExistente = await reutilizarCarpeta(drivePolizaFolderId, carpetaContenedoraPolizaId);
    const polizaFolderId = polizaExistente
        || await buscarOCrearCarpeta(nombrePolizaSeguro, carpetaContenedoraPolizaId);

    return {
        driveEmpresaFolderId: empresaFolderId,
        driveClienteFolderId: clienteFolderId,
        driveFlotillaFolderId: flotillaFolderId,
        drivePolizaFolderId: polizaFolderId
    };
}

async function asegurarSubcarpetaPoliza({ polizaFolderId, tipo, folderId, endososFolderId }) {
    const subcarpetas = {
        poliza: { nombre: 'Poliza', clave: 'poliza' },
        renovacion: { nombre: 'Poliza', clave: 'poliza' },
        comprobante: { nombre: 'Pagos', clave: 'pagos' },
        endoso: { nombre: 'Endosos', clave: 'endosos' },
        otro: { nombre: 'Otros', clave: 'otros' }
    };
    if (tipo === 'movimientosFlotilla') {
        const carpetaEndosos = await asegurarSubcarpetaPoliza({
            polizaFolderId,
            tipo: 'endoso',
            folderId: endososFolderId
        });
        const existente = await reutilizarCarpeta(folderId, carpetaEndosos.id);
        const id = existente || await buscarOCrearCarpeta('Movimientos_Flotilla', carpetaEndosos.id);
        return { id, clave: 'movimientosFlotilla', nombre: 'Movimientos_Flotilla' };
    }
    const subcarpeta = subcarpetas[tipo];
    if (!subcarpeta) throw new Error('El tipo de documento no tiene una subcarpeta válida.');
    const existente = await reutilizarCarpeta(folderId, polizaFolderId);
    const id = existente || await buscarOCrearCarpeta(subcarpeta.nombre, polizaFolderId);
    return { id, clave: subcarpeta.clave, nombre: subcarpeta.nombre };
}

async function buscarArchivoEnCarpeta(folderId, hash, size, referenceMovementId = null) {
    const drive = await getDriveClient();
    const referenciaQuery = referenceMovementId
        ? ` or appProperties has { key='referenceMovementId' and value='${escaparValorQueryDrive(referenceMovementId)}' }`
        : '';
    const response = await drive.files.list({
        q: `'${folderId}' in parents and trashed = false and (appProperties has { key='sha256' and value='${hash}' }${referenciaQuery})`,
        spaces: 'drive',
        pageSize: 100,
        fields: 'files(id, name, size, appProperties)',
        supportsAllDrives: true,
        includeItemsFromAllDrives: true
    });
    const archivos = response.data.files || [];
    const matchReferencia = referenceMovementId
        ? archivos.find(file => file.appProperties?.referenceMovementId === referenceMovementId)
        : null;
    if (matchReferencia) return matchReferencia;
    const match = archivos.find(file =>
        file.appProperties?.sha256 === hash && Number(file.size) === size
    );
    return match || null;
}

function obtenerMensajeErrorSeguro(error) {
    return String(error?.message || 'Error desconocido')
        .replace(/Bearer\s+\S+/gi, 'Bearer [dato omitido]')
        .replace(/\b(?:ya29\.[\w.-]+|1\/\/[\w.-]+|GOCSPX-[\w-]+|AIza[\w-]{30,})\b/g, '[dato omitido]')
        .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, '[dato omitido]')
        .replace(/([?&](?:access_token|refresh_token|token|key|client_secret)=)[^&\s]+/gi, '$1[dato omitido]')
        .replace(/(["']?(?:access[_ ]?token|refresh[_ ]?token|client[_ ]?secret|authorization|api[_ ]?key)["']?\s*[:=]\s*["']?)[^,\s"'}]+/gi, '$1[dato omitido]')
        .slice(0, 500);
}

async function subirComprobante({
    folderId,
    nombre,
    body,
    mimeType,
    hash,
    tipo = 'comprobante',
    polizaId,
    referenceMovementId
}) {
    console.info('[Drive pólizas]', {
        event: 'upload-start',
        tipo,
        polizaId: String(polizaId || ''),
        folderId: folderId || null
    });
    try {
        const existente = await buscarArchivoEnCarpeta(folderId, hash, body.length, referenceMovementId);
        if (existente) {
            console.info('[Drive pólizas]', {
                event: 'reused',
                tipo,
                polizaId: String(polizaId || ''),
                folderId,
                driveFileId: existente.id
            });
            return { driveFileId: existente.id, status: 'reused' };
        }

        const drive = await getDriveClient();
        const response = await drive.files.create({
            requestBody: {
                name: nombre,
                parents: [folderId],
                appProperties: {
                    sha256: hash,
                    ...(referenceMovementId ? { referenceMovementId: String(referenceMovementId) } : {})
                }
            },
            media: {
                mimeType,
                body: Readable.from([body])
            },
            fields: 'id',
            supportsAllDrives: true
        });
        console.info('[Drive pólizas]', {
            event: 'uploaded',
            tipo,
            polizaId: String(polizaId || ''),
            folderId,
            driveFileId: response.data.id
        });
        return { driveFileId: response.data.id, status: 'uploaded' };
    } catch (error) {
        console.error('[Drive pólizas]', {
            event: 'failed',
            tipo,
            polizaId: String(polizaId || ''),
            folderId: folderId || null,
            code: error.code || error.response?.status || null,
            message: obtenerMensajeErrorSeguro(error)
        });
        throw error;
    }
}

async function obtenerMetadatosArchivo(fileId) {
    const drive = await getDriveClient();
    try {
        const response = await drive.files.get({
            fileId,
            fields: 'id, name, mimeType, size, trashed',
            supportsAllDrives: true
        });
        return response.data.trashed === true ? null : response.data;
    } catch (error) {
        if (error.code === 404 || error.response?.status === 404) return null;
        throw error;
    }
}

async function obtenerStreamArchivo(fileId) {
    const drive = await getDriveClient();
    const response = await drive.files.get(
        { fileId, alt: 'media', supportsAllDrives: true },
        { responseType: 'stream' }
    );
    return response.data;
}

async function mandarArchivoPapelera(fileId) {
    const drive = await getDriveClient();
    const response = await drive.files.update({
        fileId,
        requestBody: { trashed: true },
        fields: 'id, trashed',
        supportsAllDrives: true
    });
    return response.data;
}

module.exports = {
    asegurarCarpetasPoliza,
    asegurarSubcarpetaPoliza,
    buscarOCrearCarpeta,
    mandarArchivoPapelera,
    obtenerMetadatosArchivo,
    obtenerStreamArchivo,
    subirComprobante
};
