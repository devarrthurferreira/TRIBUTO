import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { accountSecurity, technologyProfile, createTechnologyUsersHandler } from '../src/platform/technology-users.mjs';
import { TechnologyUsersStore } from '../src/platform/technology-users-store.mjs';
import { createPlatformRouter } from '../src/platform/routes.mjs';
import { hashPassword, verifyPassword } from '../src/platform/auth.mjs';
import { userStatus, securityLabel, userDate, validPasswordReset } from '../web/technology-users.js';
import { serveStatic } from '../src/api/static.mjs';
import { readFile } from 'node:fs/promises';

const actorPassword = 'Admin-de-Teste-2026!';
const oldPassword = 'Senha-anterior-2026!';
const newPassword = 'Senha-nova-2026!';
const [actorHash, oldHash] = await Promise.all([hashPassword(actorPassword), hashPassword(oldPassword)]);
const openCompany = '11222333000181', hiddenCompany = '04252011000110';
function person(input = {}) {
  return { _id: randomUUID(), name: 'Pessoa de teste', username: 'pessoa.teste', email: 'pessoa@example.org',
    role: 'member', active: true, passwordHash: oldHash, companyCnpjs: [openCompany, hiddenCompany],
    moduleGrants: { tecnologia: 'manage', fiscal: { level: 'edit', blockedActions: ['workItemCreate'] } },
    accessPending: false, createdAt: new Date('2026-01-01T12:00:00Z'), ...input };
}
function fixture() {
  const actor = person({ role: 'admin', passwordHash: actorHash, hiddenCompanyCnpjs: [hiddenCompany] });
  const target = person();
  const users = [target];
  const audit = [], resets = [], disconnects = [];
  const attempts = new Map();
  const store = {
    listUsers: async () => users,
    findUserById: async id => [actor, ...users].find(user => user._id === id),
    getUserProfile: async () => ({ firstName: 'Pessoa', lastName: 'Teste', cpf: '12345678909', birthDate: '1990-01-01',
      email: 'pessoal@example.org', phone: '32999999999', admissionDate: '2026-01-01', hasChildren: false,
      childrenCount: 0, address: { cep: '36000000', street: 'Rua de teste', number: '1', neighborhood: 'Centro', token: 'secret' },
      password: 'secret', passwordHash: oldHash, secret: 'secret' }),
    audit: async (...args) => audit.push(args),
    reserveLoginAttempt: async key => { const n = (attempts.get(key) || 0) + 1; attempts.set(key, n); return n; },
    clearLoginFailures: async key => attempts.delete(key),
  };
  const accounts = {
    passwordFlags: async ids => new Map(users.filter(user => ids.includes(user._id)).map(user => [user._id, Boolean(user.passwordHash)])),
    activity: async () => ({ lastLoginAt: null, activeSessions: 2 }),
    resetPassword: async (user, hash, by) => { resets.push({ user, hash, by }); return ['server-only-session']; },
  };
  const handler = createTechnologyUsersHandler({ store, accounts, onReset: id => disconnects.push(id) });
  async function call(path = '/technology/users', { method = 'GET', body, viewer = actor } = {}) {
    const req = { url: '/v1/platform' + path, method };
    let response;
    try {
      const handled = await handler({ req, res: {}, route: path.split('?')[0], user: viewer,
        send: (_, status, data) => { response = { status, body: data }; return true; }, readBody: async () => body });
      return response || { handled };
    } catch (error) { return { status: error.status, body: { error: error.code, message: error.message }, error }; }
  }
  return { actor, target, users, store, accounts, audit, resets, disconnects, attempts, call };
}

test('perfil e status de segurança usam lista explícita sem senhas, hashes, tokens ou segredos', () => {
  const data = accountSecurity(person({ secret: 'leak' }));
  assert.equal(data.password.configured, true); assert.equal(data.password.recoverable, false);
  assert.equal(data.platformTwoFactor.status, 'not_implemented');
  for (const field of ['platformTwoFactor', 'mailboxTwoFactor', 'documentForwarding']) assert.equal(data[field].enabled, null);
  assert.equal(data.documentForwarding.destination, null);
  assert.equal(accountSecurity({}).password.configured, null);
  assert.equal(accountSecurity({ passwordHash: null }).password.configured, false);
  const profile = technologyProfile({ firstName: 'Nome', secret: 'leak', password: 'leak', token: 'leak',
    hasChildren: false, childrenCount: 0, address: { street: 'Rua', smtpPassword: 'leak' } });
  assert.equal(profile.hasChildren, false); assert.equal(profile.childrenCount, 0);
  assert.equal(profile.address.street, 'Rua'); assert.doesNotMatch(JSON.stringify({ data, profile }), /leak|scrypt/);
});

test('somente administrador ativo consulta fichas; gestão de Tecnologia não autoriza dados pessoais', async () => {
  const f = fixture();
  for (const viewer of [undefined, person(), person({ role: 'admin', active: false })]) {
    const actualViewer = viewer ?? null;
    assert.equal((await f.call('/technology/users', { viewer: actualViewer })).status, 403);
    assert.equal((await f.call('/technology/users/' + f.target._id, { viewer: actualViewer })).status, 403);
  }
  assert.equal(f.audit.length, 0);
});

test('lista pagina e pesquisa sem acento, limita filtros e não expõe hash ou CNPJ protegido', async () => {
  const f = fixture(); f.target.name = 'Álvaro Ferreira';
  for (let i = 0; i < 30; i++) f.users.push(person({ name: `Usuário ${String(i).padStart(2,'0')}` }));
  let response = await f.call();
  assert.equal(response.status, 200); assert.equal(response.body.total, 31); assert.equal(response.body.users.length, 25);
  assert.equal(response.body.pages, 2); assert.deepEqual(response.body.users[0].companyCnpjs, [openCompany]);
  assert.equal(response.body.users[0].security.password.configured, true);
  assert.doesNotMatch(JSON.stringify(response.body), /scrypt\$|passwordHash|04252011000110/);
  response = await f.call('/technology/users?page=2'); assert.equal(response.body.users.length, 6);
  response = await f.call('/technology/users?page=999'); assert.equal(response.body.page, 2);
  response = await f.call('/technology/users?search=alvaro'); assert.equal(response.body.total, 1);
  f.target.active = false;
  assert.equal((await f.call('/technology/users?status=inactive')).body.total, 1);
  f.target.accessPending = true;
  assert.equal((await f.call('/technology/users?status=pending')).body.total, 1);
  for (const query of ['page=0', 'page=-1', 'page=1.5', 'page=1000000', 'status=admin', 'search=' + 'x'.repeat(101)]) {
    assert.equal((await f.call('/technology/users?' + query)).status, 400, query);
  }
  assert.ok(f.audit.every(event => event[0] === 'technology.users.list' && event.length === 3));
});

test('ficha completa mantém filtros de carteira, perfil sem segredos e permissões efetivas', async () => {
  const f = fixture();
  const result = await f.call('/technology/users/' + f.target._id);
  assert.equal(result.status, 200); assert.equal(result.body.profile.email, 'pessoal@example.org');
  assert.equal(result.body.profile.childrenCount, 0); assert.equal(result.body.profile.address.number, '1');
  assert.equal(result.body.activity.activeSessions, 2); assert.equal(result.body.canResetPassword, true);
  assert.equal(result.body.capabilities.fiscal.workItemCreate, false);
  assert.deepEqual(result.body.user.companyCnpjs, [openCompany]);
  assert.doesNotMatch(JSON.stringify(result.body), /scrypt\$|passwordHash|secret|04252011000110/);
  assert.deepEqual(f.audit, [['technology.user.read', f.actor._id, f.target._id]]);
  f.target.active = false;
  assert.deepEqual((await f.call('/technology/users/' + f.target._id)).body.permissions, {});
});

test('reset exige reautenticação correta, não devolve senhas, revoga sessões e não altera outros atributos', async () => {
  const f = fixture(); const snapshot = structuredClone(f.target);
  let result = await f.call('/technology/users/' + f.target._id + '/reset-password', {
    method: 'POST', body: { adminPassword: 'incorreta', newPassword },
  });
  assert.equal(result.status, 401); assert.equal(result.body.error, 'INVALID_CREDENTIALS'); assert.equal(f.resets.length, 0);
  result = await f.call('/technology/users/' + f.target._id + '/reset-password', {
    method: 'POST', body: { adminPassword: actorPassword, newPassword },
  });
  assert.equal(result.status, 200); assert.deepEqual(result.body, { ok: true, sessionsRevoked: true });
  assert.equal(f.resets.length, 1); assert.ok(await verifyPassword(newPassword, f.resets[0].hash));
  assert.equal(f.resets[0].by._id, f.actor._id); assert.deepEqual(f.target, snapshot);
  assert.deepEqual(f.disconnects, ['server-only-session']); assert.equal(f.attempts.size, 0);
  assert.doesNotMatch(JSON.stringify(result.body), /Senha|scrypt|server-only-session/);
  assert.deepEqual(f.audit[0], ['user.password.reset.denied', f.actor._id, f.target._id]);
});

test('reset bloqueia senha repetida, tamanhos inválidos, autosserviço administrativo e conta sem login', async () => {
  const f = fixture();
  const reset = (id, newValue = newPassword) => f.call('/technology/users/' + id + '/reset-password',
    { method: 'POST', body: { adminPassword: actorPassword, newPassword: newValue } });
  assert.equal((await reset(f.target._id, oldPassword)).body.error, 'PASSWORD_REUSED');
  for (const value of ['', 'short', 'x'.repeat(129), 5]) assert.equal((await reset(f.target._id, value)).status, 400);
  assert.equal((await reset(f.actor._id)).body.error, 'PROTECTED_ADMIN');
  f.target.role = 'admin'; assert.equal((await reset(f.target._id)).body.error, 'PROTECTED_ADMIN');
  f.target.role = 'member'; f.target.email = f.target.username = null;
  assert.equal((await reset(f.target._id)).body.error, 'USER_ACCESS_PENDING');
  assert.equal(f.resets.length, 0);
});

test('limite de reautenticação é compartilhado entre alvos e não contornável trocando usuário', async () => {
  const f = fixture(); const other = person(); f.users.push(other);
  for (let i = 0; i < 6; i++) {
    const result = await f.call('/technology/users/' + (i % 2 ? other._id : f.target._id) + '/reset-password', {
      method: 'POST', body: { adminPassword: 'errada', newPassword },
    });
    assert.equal(result.status, i < 5 ? 401 : 429);
  }
  assert.equal(f.attempts.size, 1); assert.equal(f.resets.length, 0);
});

test('rotas inválidas e métodos errados não acionam alterações', async () => {
  const f = fixture();
  assert.equal((await f.call('/technology/users/not-a-uuid')).status, 404);
  assert.equal((await f.call('/technology/users/' + randomUUID())).status, 404);
  assert.equal((await f.call('/technology/users/' + f.target._id, { method: 'PATCH' })).status, 405);
  assert.equal((await f.call('/technology/users/' + f.target._id + '/reset-password')).status, 405);
  assert.equal((await f.call('/unrelated')).handled, false);
});

test('integração preserva sessão, CSRF, no-store e sigilo antes de acessar o armazenamento', async () => {
  const f = fixture(); let authenticated = true;
  f.store.findSession = async () => authenticated ? { userId: f.actor._id, csrfToken: 'csrf-valid' } : null;
  f.store.rows = async (_, ids) => ids.map(id => ({ id, configured: 1 }));
  f.store.one = async sql => sql.includes('COUNT') ? { n: 2 } : null;
  const router = createPlatformRouter({ store: f.store });
  const call = async (method, path, csrf = 'csrf-valid') => {
    const req = Readable.from(method === 'POST' ? [Buffer.from(JSON.stringify({ adminPassword: actorPassword, newPassword }))] : []);
    req.method = method; req.url = '/v1/platform' + path;
    req.headers = { cookie: 'tributo_session=' + 'a'.repeat(64), 'x-csrf-token': csrf, 'content-type': 'application/json' };
    const response = {};
    const res = { writeHead: (status, headers) => Object.assign(response, { status, headers }), end: text => { response.body = JSON.parse(text); } };
    await router(req, res, req.url.split('?')[0]); return response;
  };
  const response = await call('GET', '/technology/users?search=Pessoa');
  assert.equal(response.status, 200); assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal((await call('GET', '/technology/users/' + f.target._id)).status, 200);
  assert.equal((await call('POST', '/technology/users/' + f.target._id + '/reset-password', 'bad')).body.error, 'CSRF');
  authenticated = false;
  assert.equal((await call('GET', '/technology/users')).status, 401);
  assert.equal((await call('POST', '/technology/users/' + f.target._id + '/reset-password')).status, 401);
});

function transactionFixture({ restricted = false, actorChanged = false, targetChanged = false, auditFails = false } = {}) {
  const actor = person({ role: 'admin', passwordHash: actorHash }); const target = person();
  const calls = []; let committed = false, rolledBack = false;
  const connection = { execute: async (sql, params) => {
    calls.push({ sql, params });
    if (sql.startsWith('SELECT id, role')) return [[{ id: actor._id, role: actorChanged ? 'member' : 'admin', active: 1, password_hash: actorHash }]];
    if (sql.startsWith('SELECT u.id')) return [[{ id: target._id, role: 'member', email: target.email, password_hash: targetChanged ? 'changed' : oldHash }]];
    if (sql.includes('platform_client_visibility_members')) return [restricted ? [{ 1: 1 }] : []];
    if (sql.startsWith('SELECT id FROM platform_sessions')) return [[{ id: 'server-only-session' }]];
    return [{ affectedRows: 1 }];
  } };
  const platform = { transaction: async fn => { try { const result = await fn(connection); committed = true; return result; }
    catch (error) { rolledBack = true; throw error; } },
    insertAudit: async (...args) => { calls.push({ audit: args.slice(1) }); if (auditFails) throw new Error('Audit failed'); } };
  const accounts = new TechnologyUsersStore(platform);
  return { actor, target, calls, accounts, state: () => ({ committed, rolledBack }) };
}

test('transação revalida administrador, hash atual e empresas protegidas antes de gravar', async () => {
  for (const [options, code] of [[{ restricted: true }, 'USER_PROVISION_FORBIDDEN'],
    [{ actorChanged: true }, 'FORBIDDEN'], [{ targetChanged: true }, 'STALE_PASSWORD']]) {
    const f = transactionFixture(options);
    await assert.rejects(f.accounts.resetPassword(f.target, 'new-hash', f.actor), error => error.code === code);
    assert.deepEqual(f.state(), { committed: false, rolledBack: true });
    assert.ok(!f.calls.some(call => /^(UPDATE|DELETE)/.test(call.sql || '')));
  }
});

test('troca e revogação pertencem à mesma transação auditada; não reativa usuário', async () => {
  const f = transactionFixture();
  assert.deepEqual(await f.accounts.resetPassword(f.target, 'new-hash', f.actor), ['server-only-session']);
  assert.deepEqual(f.state(), { committed: true, rolledBack: false });
  const update = f.calls.find(call => call.sql?.startsWith('UPDATE'));
  assert.equal(update.params[0], 'new-hash'); assert.equal(update.params[3], f.target._id);
  assert.doesNotMatch(update.sql, /active\s*=/); assert.ok(update.params[1] instanceof Date);
  const revocation = f.calls.find(call => call.sql?.startsWith('DELETE'));
  assert.deepEqual(revocation.params, [f.target._id]);
  assert.deepEqual(f.calls.at(-1).audit, ['user.password.reset', f.actor._id, f.target._id]);
  const failed = transactionFixture({ auditFails: true });
  await assert.rejects(failed.accounts.resetPassword(failed.target, 'new-hash', failed.actor));
  assert.deepEqual(failed.state(), { committed: false, rolledBack: true });
});

test('diretório consulta apenas flag da senha; atividade diferencia ausência de registro', async () => {
  const calls = [];
  const accounts = new TechnologyUsersStore({
    rows: async (sql, args) => { calls.push({ sql, args }); return [{ id: 'one', configured: 0 }, { id: 'two', configured: 1 }]; },
    one: async sql => sql.includes('COUNT') ? { n: '2' } : { at: '2026-12-17 12:30:00.000' },
  });
  assert.equal((await accounts.passwordFlags([])).size, 0); assert.equal(calls.length, 0);
  assert.deepEqual([...await accounts.passwordFlags(['one', 'two'])], [['one', false], ['two', true]]);
  assert.match(calls[0].sql, /AS configured/); assert.match(calls[0].sql, /IN \(\?,\?\)/);
  assert.deepEqual(await accounts.activity('one'), { lastLoginAt: '2026-12-17T12:30:00.000Z', activeSessions: 2 });
});

test('interface distingue indisponível, não verificado e inativo sem inventar confirmação', () => {
  assert.equal(userStatus({ accessPending: true, active: false })[0], 'Cadastro pendente');
  assert.equal(userStatus({ active: true })[0], 'Ativo');
  assert.equal(userStatus({ active: false })[0], 'Inativo');
  assert.equal(securityLabel({ enabled: false }), 'Não verificado');
  assert.equal(securityLabel({ status: 'unverified', enabled: false }), 'Não verificado');
  assert.equal(securityLabel({ status: 'not_implemented' }), 'Não implementado');
  assert.equal(securityLabel({ status: 'verified', enabled: true }), 'Ativo');
  assert.equal(securityLabel({ status: 'verified', enabled: false }), 'Inativo');
  assert.equal(userDate('2026-12-17'), '17/12/2026'); assert.equal(userDate('invalid'), 'Não informado');
  assert.equal(validPasswordReset(newPassword, newPassword), '');
  assert.ok(validPasswordReset('short', 'short')); assert.ok(validPasswordReset(newPassword, oldPassword));
});

test('navegação interna, arquivo estático e descarte dos dados são integrados ao painel', async () => {
  const app = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
  const sectors = await readFile(new URL('../web/sectors.js', import.meta.url), 'utf8');
  assert.match(sectors, /sector\.admin && sector\.id === 'tecnologia'/);
  assert.match(sectors, /\{ id: 'users', label: 'Usuários' \}/);
  assert.match(app, /panel === 'users' && isAdmin\(\)/);
  assert.match(app, /closeTechnologyUsers\(\);\s*sectorNavigation\.leave/);
  assert.match(app, /sector\?\.id !== 'tecnologia'.*closeTechnologyUsers\(\)/);
  assert.match(app, /'app-cliente', 'users', AGENT_OVERVIEW/);
  for (const path of ['/technology-users.js', '/technology-users.css', '/setor/tecnologia']) {
    let response;
    assert.equal(await serveStatic({ method: 'GET' }, { writeHead: (status, headers) => { response = { status, headers }; },
      end: data => { response.data = data.toString(); } }, path), true);
    assert.equal(response.status, 200); assert.equal(response.headers['cache-control'], 'no-store');
    if (path === '/setor/tecnologia') assert.match(response.data, /id="technologyUsers" hidden/);
  }
  const ui = await readFile(new URL('../web/technology-users.js', import.meta.url), 'utf8');
  assert.doesNotMatch(ui, /innerHTML|localStorage|sessionStorage/);
  assert.match(ui, /controller\.abort\(\)/); assert.match(ui, /root\.replaceChildren\(\)/);
});
