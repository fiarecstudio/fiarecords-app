const express = require('express');
const router = express.Router();
const Usuario = require('../models/Usuario');
const Artista = require('../models/Artista');
const auth = require('../middleware/auth');
const { applyTenantFilter, buildQueryFilter, hasTenantAccess } = require('../middleware/tenantFilter');
const bcrypt = require('bcryptjs');

const CAMPOS_SENSIBLES_USUARIO = '-password -resetPasswordToken -resetPasswordExpires -refreshToken';
const esSuperAdmin = usuario => Boolean(usuario?.isSuperAdmin || usuario?.role === 'superadmin');
const tienePermisoAdmin = usuario => esSuperAdmin(usuario) || usuario?.role === 'admin';
const requireAdmin = (req, res, next) => {
    if (!tienePermisoAdmin(req.user)) {
        return res.status(403).json({ error: 'Solo administradores pueden gestionar usuarios.' });
    }
    return next();
};

router.use(auth);
router.use(applyTenantFilter); // FASE 3: Aplicar filtro de empresa automáticamente

// ==========================================
// OBTENER ASESORES (asesores + admins para asignación/reasignación)
// ==========================================
router.get('/asesores', async (req, res) => {
    try {
        const filtro = buildQueryFilter(req, { role: { $in: ['asesor', 'admin'] }, isDeleted: false });
        const asesores = await Usuario.find(filtro).select(CAMPOS_SENSIBLES_USUARIO).sort({ createdAt: -1 });
        res.json({ asesores });
    } catch (err) {
        res.status(500).json({ error: 'Error al obtener asesores' });
    }
});

// ==========================================
// CREAR ASESOR (Solo admins pueden crear asesores)
// ==========================================
router.post('/asesores', requireAdmin, async (req, res) => {
    try {
        const { username, email, password, empresaId } = req.body;
        const empresaIdFinal = esSuperAdmin(req.user)
            ? (empresaId || req.tenantFilter?.empresaId || req.user.empresaId)
            : req.user.empresaId;
        if (!empresaIdFinal || (!esSuperAdmin(req.user) && empresaId && empresaId.toString() !== req.user.empresaId?.toString())) {
            return res.status(403).json({ error: 'No autorizado para crear usuarios en otra empresa.' });
        }

        if (!username || !password) {
            return res.status(400).json({ error: 'Usuario y contraseña son obligatorios' });
        }

        // Verificar si el usuario ya existe
        const existeUsuario = await Usuario.findOne({
            username: username.trim(),
            empresaId: empresaIdFinal,
            isDeleted: false
        }).select(CAMPOS_SENSIBLES_USUARIO);

        if (existeUsuario) {
            return res.status(400).json({ error: 'El usuario ya existe' });
        }

        // Crear asesor con role 'asesor'
        const nuevoAsesor = new Usuario({
            username: username.trim(),
            email: email ? email.trim() : undefined,
            password,
            role: 'asesor',
            empresaId: empresaIdFinal,
            estado: 'activo',
            permisos: ['polizas']
        });

        await nuevoAsesor.save();
        res.status(201).json({
            message: 'Asesor creado exitosamente',
            asesor: await Usuario.findById(nuevoAsesor._id).select(CAMPOS_SENSIBLES_USUARIO)
        });
    } catch (err) {
        console.error('[POST /api/usuarios/asesores] Error:', err);
        res.status(500).json({ error: 'Error al crear asesor: ' + err.message });
    }
});

// ==========================================
// OBTENER USUARIOS (ACTIVOS)
// ==========================================
router.get('/', async (req, res) => {
    try {
        const filtro = buildQueryFilter(req, { isDeleted: false });
        const usuarios = await Usuario.find(filtro).select(CAMPOS_SENSIBLES_USUARIO).sort({ createdAt: -1 });
        res.json(usuarios);
    } catch (err) {
        res.status(500).json({ error: 'Error al obtener usuarios' });
    }
});

// ==========================================
// NUEVO: OBTENER USUARIOS EN PAPELERA (SOLUCIÓN TEMA 1)
// ==========================================
// Esta ruta faltaba, por eso no cargaban en la papelera.
router.get('/papelera/all', async (req, res) => {
    try {
        const filtro = buildQueryFilter(req, { isDeleted: true });
        const usuarios = await Usuario.find(filtro).select(CAMPOS_SENSIBLES_USUARIO).sort({ createdAt: -1 });
        res.json(usuarios);
    } catch (err) {
        res.status(500).json({ error: 'Error al obtener papelera de usuarios' });
    }
});

// ==========================================
// CREAR USUARIO
// ==========================================
router.post('/', requireAdmin, async (req, res) => {
    try {
        let { username, email, password, role, permisos, artistaId, empresaId } = req.body;
        const superAdmin = esSuperAdmin(req.user);
        if (!superAdmin && role && String(role).toLowerCase() === 'superadmin') {
            return res.status(403).json({ error: 'No puedes asignar el rol superadmin.' });
        }
        if (!superAdmin && req.body.isSuperAdmin === true) {
            return res.status(403).json({ error: 'No puedes asignar privilegios de superadmin.' });
        }
        if (!superAdmin && empresaId && empresaId.toString() !== req.user.empresaId?.toString()) {
            return res.status(403).json({ error: 'No autorizado para crear usuarios en otra empresa.' });
        }
        
        // Limpiar email vacío para que sparse index lo ignore
        if (email === "" || (email && email.trim() === "")) {
            email = undefined;
        }
        
        // FASE 4: Determinar empresaId según rol del creador (ANTES de validar email)
        let empresaIdFinal = req.user.empresaId;
        if (superAdmin && empresaId) {
            // Super Admin puede asignar a cualquier empresa
            empresaIdFinal = empresaId;
        }
        if (!empresaIdFinal) return res.status(400).json({ error: 'Se requiere una empresa para crear el usuario.' });
        
        // Validar correo único por empresa (solo si se proporcionó email válido)
        if (email && email.trim() !== '') {
            const existeEmail = await Usuario.findOne({ 
                email: email.trim(), 
                empresaId: empresaIdFinal,
                isDeleted: false 
            }).select(CAMPOS_SENSIBLES_USUARIO);
            if (existeEmail) {
                return res.status(400).json({ error: 'El correo ya está en uso en esta empresa' });
            }
        }

        // Preparar datos del usuario (excluir email si es null/vacío para evitar duplicados)
        const userData = { 
            username, 
            password, 
            role, 
            permisos,
            artistaId: artistaId || null,
            empresaId: empresaIdFinal // FASE 4: Asignar empresa según contexto
        };
        
        // Solo incluir email si tiene valor válido
        if (email && email.trim() !== '') {
            userData.email = email.trim();
        }
        
        const nuevoUsuario = new Usuario(userData);
        await nuevoUsuario.save();
        res.status(201).json(await Usuario.findById(nuevoUsuario._id).select(CAMPOS_SENSIBLES_USUARIO));
    } catch (err) {
        console.error("[Error crear usuario]", err.message);
        res.status(400).json({ error: 'Error al crear usuario: ' + err.message });
    }
});

// ==========================================
// ACTUALIZAR USUARIO
// ==========================================
router.put('/:id', requireAdmin, async (req, res) => {
    try {
        const { username, email, role, permisos, password, artistaId, empresaId, estado } = req.body;
        const usuarioId = req.params.id;
        const usuarioExistente = await Usuario.findById(usuarioId).select(CAMPOS_SENSIBLES_USUARIO);
        if (!usuarioExistente) return res.status(404).json({ error: 'Usuario no encontrado' });
        if (!hasTenantAccess(req, usuarioExistente)) {
            return res.status(403).json({ error: 'No autorizado: El usuario no pertenece a tu empresa.' });
        }
        if (!esSuperAdmin(req.user) && esSuperAdmin(usuarioExistente)) {
            return res.status(403).json({ error: 'No autorizado para modificar una cuenta superadmin.' });
        }
        if (!esSuperAdmin(req.user) && role && String(role).toLowerCase() === 'superadmin') {
            return res.status(403).json({ error: 'No puedes asignar el rol superadmin.' });
        }
        if (!esSuperAdmin(req.user) && req.body.isSuperAdmin === true) {
            return res.status(403).json({ error: 'No puedes asignar privilegios de superadmin.' });
        }

        // 1. Validar si el email nuevo ya existe
        if (email) {
            const emailOcupado = await Usuario.findOne({
                email: email,
                empresaId: usuarioExistente.empresaId,
                _id: { $ne: usuarioId },
                isDeleted: false
            }).select(CAMPOS_SENSIBLES_USUARIO);
            if (emailOcupado) {
                return res.status(400).json({ error: 'El correo ya está siendo usado por otro usuario.' });
            }
        }

        // 2. Preparar objeto de actualización
        let datosActualizar = {};
        if (username) datosActualizar.username = username;
        if (email) datosActualizar.email = email;
        if (role) datosActualizar.role = role;
        if (permisos) datosActualizar.permisos = permisos;
        
        if (artistaId !== undefined) {
            datosActualizar.artistaId = artistaId || null;
        }

        // FASE 4: Manejo de empresaId (asignación / aprobación de empresa)
        if (empresaId !== undefined && empresaId !== null && empresaId !== '') {
            if (esSuperAdmin(req.user)) {
                datosActualizar.empresaId = empresaId;
            } else if (req.user.empresaId && empresaId.toString() === req.user.empresaId.toString()) {
                // Los administradores de empresa no reasignan cuentas a otro tenant.
            } else {
                return res.status(403).json({ error: 'No autorizado para asignar otra empresa.' });
            }
        }

        if (estado !== undefined && ['activo', 'pendiente'].includes(estado)) {
            if (tienePermisoAdmin(req.user)) {
                datosActualizar.estado = estado;
            } else {
                return res.status(403).json({ error: 'No autorizado para cambiar el estado del usuario.' });
            }
        }

        // 3. Manejo de Contraseña
        if (password && password.trim() !== "") {
            const salt = await bcrypt.genSalt(10);
            const hashedPassword = await bcrypt.hash(password, salt);
            datosActualizar.password = hashedPassword;
        }

        // 4. Actualizar Usuario
        // FASE 3: Verificar que el usuario a actualizar pertenece a la empresa (si no es Super Admin)
        const usuarioActualizado = await Usuario.findByIdAndUpdate(
            usuarioId,
            { $set: datosActualizar },
            { new: true }
        ).select(CAMPOS_SENSIBLES_USUARIO);

        res.json(usuarioActualizado);

    } catch (err) {
        console.error(err);
        res.status(400).json({ error: 'Error al actualizar usuario' });
    }
});

// ==========================================
// MOVER A PAPELERA (Soft Delete)
// ==========================================
router.delete('/:id', requireAdmin, async (req, res) => {
    try {
        const usuario = await Usuario.findById(req.params.id).select(CAMPOS_SENSIBLES_USUARIO);
        if (!usuario) return res.status(404).json({ error: 'Usuario no encontrado' });
        if (!hasTenantAccess(req, usuario)) return res.status(403).json({ error: 'No autorizado' });
        await Usuario.findByIdAndUpdate(req.params.id, { isDeleted: true }).select(CAMPOS_SENSIBLES_USUARIO);
        res.status(204).send();
    } catch (err) { res.status(500).json({ error: 'Error al eliminar' }); }
});

// ==========================================
// RESTAURAR USUARIO (NUEVO PARA FUNCIONALIDAD COMPLETA)
// ==========================================
router.put('/:id/restaurar', requireAdmin, async (req, res) => {
    try {
        const usuario = await Usuario.findById(req.params.id).select(CAMPOS_SENSIBLES_USUARIO);
        if (!usuario) return res.status(404).json({ error: 'Usuario no encontrado' });
        if (!hasTenantAccess(req, usuario)) return res.status(403).json({ error: 'No autorizado' });
        await Usuario.findByIdAndUpdate(req.params.id, { isDeleted: false }).select(CAMPOS_SENSIBLES_USUARIO);
        res.json({ message: 'Usuario restaurado' });
    } catch (err) { res.status(500).json({ error: 'Error al restaurar' }); }
});

// ==========================================
// ELIMINAR PERMANENTE
// ==========================================
router.delete('/:id/permanente', requireAdmin, async (req, res) => {
    try {
        const usuario = await Usuario.findById(req.params.id).select(CAMPOS_SENSIBLES_USUARIO);
        if (!usuario) return res.status(404).json({ error: 'Usuario no encontrado' });
        if (!hasTenantAccess(req, usuario)) return res.status(403).json({ error: 'No autorizado' });
        await Usuario.findByIdAndDelete(req.params.id).select(CAMPOS_SENSIBLES_USUARIO);
        res.status(204).send();
    } catch (err) { res.status(500).json({ error: 'Error eliminar permanente' }); }
});

module.exports = router;