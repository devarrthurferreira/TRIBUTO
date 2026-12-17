import { ApiError, sha256 } from '../api/validation.mjs';
import { hashPassword, verifyPassword } from './auth.mjs';
import { MODULES, publicUser, canAccessCompany, permissionsFor, capabilitiesFor, resourcePermissionsFor } from './policy.mjs';
import { TechnologyUsersStore } from './technology-users-store.mjs';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const fail = (status, code, message) => { throw new ApiError(status, code, message); };
const normalize = value => String(value ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const date = value => value instanceof Date ? value.toISOString() : value ?? null;

export function accountSecurity(person, configured = Object.hasOwn(person, 'passwordHash') ? Boolean(person.passwordHash) : null) {
  return {
    password: { configured, changedAt: date(person.passwordChangedAt), recoverable: false },
    // There is no MFA challenge in the platform login flow. Do not infer MFA from a field or SMTP settings.
    platformTwoFactor: { status: 'not_implemented', enabled: null, source: 'platform_login' },
    mailboxTwoFactor: { status: 'unverified', enabled: null, source: 'provider_not_connected' },
    documentForwarding: { status: 'unverified', enabled: null, destination: null, verifiedAt: null,
      source: 'provider_not_connected' },
  };
}

export function technologyProfile(profile) {
  if (!profile) return null;
  const text = key => typeof profile[key] === 'string' ? profile[key] : null;
  const address = profile.address && typeof profile.address === 'object' ? profile.address : {};
  return {
    firstName: text('firstName'), lastName: text('lastName'), cpf: text('cpf'), birthDate: text('birthDate'),
    email: text('email'), phone: text('phone'), admissionDate: text('admissionDate'),
    hasChildren: typeof profile.hasChildren === 'boolean' ? profile.hasChildren : null,
    childrenCount: Number.isInteger(profile.childrenCount) ? profile.childrenCount : null,
    address: Object.fromEntries(['cep', 'street', 'neighborhood', 'number'].map(key =>
      [key, typeof address[key] === 'string' ? address[key] : null])),
  };
}

function accountView(person, viewer, configured) {
  const safe = publicUser(person);
  return { ...safe, companyCnpjs: safe.companyCnpjs.filter(cnpj => canAccessCompany(viewer, cnpj)),
    admissionDate: person.admissionDate ?? null, updatedAt: date(person.updatedAt), security: accountSecurity(person, configured) };
}

export function createTechnologyUsersHandler({ store, accounts = new TechnologyUsersStore(store), onReset = () => {} }) {
  return async function handleTechnologyUsers({ req, res, route, user, send, readBody }) {
    if (route !== '/technology/users' && !route.startsWith('/technology/users/')) return false;
    if (!user?.active || user.role !== 'admin') fail(403, 'FORBIDDEN', 'Consulta de usuários restrita a administradores.');
    const query = new URL(req.url, 'http://localhost').searchParams;
    if (route === '/technology/users' && req.method === 'GET') {
      const search = query.get('search') ?? '';
      const status = query.get('status') ?? 'all';
      const pageValue = query.get('page') ?? '1';
      if (search.length > 100 || !['all', 'active', 'inactive', 'pending'].includes(status)
        || !/^[1-9]\d{0,5}$/.test(pageValue)) fail(400, 'INVALID_INPUT', 'Filtros de usuários inválidos.');
      const people = await store.listUsers();
      const term = normalize(search.trim());
      const filtered = people.filter(person => (!term || [person.name, person.username, person.email]
        .some(value => normalize(value).includes(term))) && (status === 'all'
          || status === 'pending' && person.accessPending
          || status === 'active' && person.active && !person.accessPending
          || status === 'inactive' && !person.active && !person.accessPending));
      filtered.sort((a, b) => String(a.name).localeCompare(String(b.name), 'pt-BR') || a._id.localeCompare(b._id));
      const pageSize = 25, total = filtered.length, pages = Math.max(1, Math.ceil(total / pageSize));
      const page = Math.min(Number(pageValue), pages);
      const rows = filtered.slice((page - 1) * pageSize, page * pageSize);
      const flags = await accounts.passwordFlags(rows.map(person => person._id));
      await store.audit('technology.users.list', user._id, 'users');
      return send(res, 200, { users: rows.map(person => accountView(person, user, flags.get(person._id) ?? null)),
        page, pageSize, total, pages, modules: MODULES.map(({ id, label }) => ({ id, label })) });
    }
    const match = /^\/technology\/users\/([^/]+)(\/reset-password)?$/.exec(route);
    if (!match || !UUID.test(match[1])) fail(404, 'NOT_FOUND', 'Rota de usuários não encontrada.');
    if ((!match[2] && req.method !== 'GET') || (match[2] && req.method !== 'POST')) {
      fail(405, 'METHOD_NOT_ALLOWED', 'Método não permitido.');
    }
    const target = await store.findUserById(match[1]);
    if (!target) fail(404, 'NOT_FOUND', 'Usuário não encontrado');
    if (!match[2]) {
      const [profile, activity] = await Promise.all([store.getUserProfile(target._id), accounts.activity(target._id)]);
      await store.audit('technology.user.read', user._id, target._id);
      return send(res, 200, { user: accountView(target, user), profile: technologyProfile(profile), activity,
        permissions: permissionsFor(target), capabilities: capabilitiesFor(target), resourcePermissions: resourcePermissionsFor(target),
        canResetPassword: target._id !== user._id && target.role !== 'admin' && Boolean(target.email || target.username) });
    }
    if (target._id === user._id || target.role === 'admin') {
      fail(403, 'PROTECTED_ADMIN', 'Contas administradoras alteram a senha pelo próprio perfil.');
    }
    if (!target.email && !target.username) fail(409, 'USER_ACCESS_PENDING', 'Cadastre um e-mail ou usuário antes de redefinir a senha.');
    const input = await readBody(req);
    if (typeof input.adminPassword !== 'string' || input.adminPassword.length < 1 || input.adminPassword.length > 128
      || typeof input.newPassword !== 'string' || input.newPassword.length < 12 || input.newPassword.length > 128) {
      fail(400, 'INVALID_INPUT', 'Informe sua senha e uma nova senha de 12 a 128 caracteres.');
    }
    const key = sha256('technology.user.password.reset:' + user._id);
    if (await store.reserveLoginAttempt(key) > 5) fail(429, 'TOO_MANY_ATTEMPTS', 'Aguarde antes de tentar novamente.');
    if (!await verifyPassword(input.adminPassword, user.passwordHash)) {
      await store.audit('user.password.reset.denied', user._id, target._id);
      fail(401, 'INVALID_CREDENTIALS', 'A senha do administrador está incorreta.');
    }
    if (await verifyPassword(input.newPassword, target.passwordHash)) {
      fail(400, 'PASSWORD_REUSED', 'Escolha uma senha diferente da atual.');
    }
    const sessions = await accounts.resetPassword(target, await hashPassword(input.newPassword), user);
    await store.clearLoginFailures(key);
    for (const id of sessions) { try { onReset(id); } catch { /* The sessions are already revoked in the database. */ } }
    return send(res, 200, { ok: true, sessionsRevoked: true });
  };
}
