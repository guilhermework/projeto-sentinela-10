const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdtemp, mkdir, readFile, readdir, writeFile, rm } = require('node:fs/promises');
const { tmpdir, networkInterfaces } = require('node:os');
const { existsSync, readFileSync } = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const vm = require('node:vm');
const bcrypt = require('bcryptjs');
const { startServer, cpf } = require('./helpers');

const root = path.resolve(__dirname, '..');
const SECRET = 'segredo-somente-para-testes-com-mais-de-32-caracteres';
const PASSWORD = 'senha-da-demo-de-teste';

async function freePort() {
  const listener = net.createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  return port;
}

// Ambiente sem variáveis herdadas que mudariam o comportamento testado.
function cleanEnv(extra) {
  const env = { ...process.env };
  for (const key of ['VERCEL', 'VERCEL_ENV', 'NODE_ENV', 'HOST', 'SESSION_SECRET', 'DEMO_PASSWORD', 'DEMO_ADMIN_SHORTCUT', 'SENTINELA_DATA_DIR']) delete env[key];
  return { ...env, ...extra };
}

// Sobe o servidor como em produção ou como na Vercel (que importa o app em vez de abrir a porta).
async function startExposed(t, { vercel = false, env = {}, db } = {}) {
  const temp = await mkdtemp(path.join(tmpdir(), 'sentinela-exposed-'));
  const dataDir = vercel ? path.join(temp, 'sentinela-data') : temp;
  if (db) {
    await mkdir(dataDir, { recursive: true });
    await writeFile(path.join(dataDir, 'db.json'), JSON.stringify(db));
  }
  const port = await freePort();
  const mode = vercel
    ? { VERCEL: '1', NODE_ENV: 'production', TEMP: temp, TMP: temp, TMPDIR: temp }
    : { NODE_ENV: 'production', HOST: '127.0.0.1', SENTINELA_DATA_DIR: temp, PORT: String(port) };
  const args = vercel ? ['-e', `require('./server').listen(${port}, '127.0.0.1')`] : ['server.js'];
  const child = spawn(process.execPath, args, { cwd: root, env: cleanEnv({ SESSION_SECRET: SECRET, DEMO_PASSWORD: PASSWORD, ...mode, ...env }), stdio: 'ignore' });
  t.after(async () => {
    if (child.exitCode === null) { child.kill('SIGTERM'); await new Promise(resolve => child.once('exit', resolve)); }
    await rm(temp, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 100 && !ready; i++) {
    try { ready = (await fetch(`${base}/api/doctors`)).ok; } catch {}
    if (!ready) await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(ready, 'servidor exposto deve iniciar');

  // Guarda cookies como um navegador faria atrás de um proxy HTTPS.
  async function request(url, { method = 'GET', body, cookie } = {}) {
    const response = await fetch(`${base}${url}`, {
      method,
      headers: { 'X-Forwarded-Proto': 'https', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
    const cookies = response.headers.getSetCookie();
    return { status: response.status, data: await response.json(), cookies, cookie: cookies.map(c => c.split(';')[0]).join('; '), headers: response.headers };
  }
  const login = (username, password = PASSWORD, cookie) => request('/api/auth/professional-login', { method: 'POST', body: { username, password }, cookie });
  const readDb = async () => JSON.parse(await readFile(path.join(dataDir, 'db.json'), 'utf8'));
  return { request, login, readDb, dataDir };
}

function exitOf(env) {
  return new Promise(async resolve => {
    const temp = await mkdtemp(path.join(tmpdir(), 'sentinela-refuse-'));
    const child = spawn(process.execPath, ['server.js'], { cwd: root, env: cleanEnv({ SENTINELA_DATA_DIR: temp, PORT: String(await freePort()), ...env }) });
    let output = '';
    child.stderr.on('data', chunk => { output += chunk; });
    const timer = setTimeout(() => child.kill(), 5000);
    child.on('exit', async code => { clearTimeout(timer); await rm(temp, { recursive: true, force: true }); resolve({ code, output }); });
  });
}

test('o servidor não abre para outras pessoas sem segredos próprios', async () => {
  for (const exposure of [{ NODE_ENV: 'production' }, { HOST: '0.0.0.0' }]) {
    for (const [env, missing] of [
      [{}, /SESSION_SECRET.*DEMO_PASSWORD/s],
      [{ SESSION_SECRET: 'curto', DEMO_PASSWORD: PASSWORD }, /SESSION_SECRET/],
      [{ SESSION_SECRET: SECRET, DEMO_PASSWORD: '123456' }, /DEMO_PASSWORD/]
    ]) {
      const result = await exitOf({ ...exposure, ...env });
      assert.notEqual(result.code, 0, JSON.stringify(exposure));
      assert.match(result.output, missing, JSON.stringify({ ...exposure, ...env }));
    }
  }
});

test('na Vercel, configurar só uma das variáveis não abre a demonstração', async () => {
  for (const [env, missing] of [
    [{ SESSION_SECRET: SECRET }, /DEMO_PASSWORD/],
    [{ DEMO_PASSWORD: PASSWORD }, /SESSION_SECRET/],
    [{ SESSION_SECRET: SECRET, DEMO_PASSWORD: '123456' }, /DEMO_PASSWORD/]
  ]) {
    const result = await exitOf({ VERCEL: '1', ...env });
    assert.notEqual(result.code, 0, JSON.stringify(env));
    assert.match(result.output, missing);
  }
});

test('na Vercel sem variáveis a demonstração abre com a senha padrão', async t => {
  const open = { vercel: true, env: { SESSION_SECRET: '', DEMO_PASSWORD: '' } };
  const first = await startExposed(t, open);
  const second = await startExposed(t, open);
  const login = await first.login('ADMIN', '123456');
  assert.equal(login.status, 200);
  assert.match(login.cookies.join(' '), /Secure/i);
  assert.equal((await second.request('/api/me', { cookie: login.cookie })).status, 200);
  assert.equal((await second.request('/api/auth/demo-admin-shortcut', { method: 'POST' })).status, 404);
  assert.equal((await second.request('/api/calls/latest')).status, 401);
});

test('em produção a senha padrão não entra e o cookie chega por trás do proxy', async t => {
  const old = { professionals: [{ id: 'prof_antigo', username: 'ADMIN', role: 'admin', displayName: 'Administrador', active: true, passwordHash: bcrypt.hashSync('123456', 10) }], patients: [] };
  const server = await startExposed(t, { db: old });
  assert.equal((await server.login('ADMIN', '123456')).status, 401, 'conta antiga troca a senha padrão');
  assert.equal((await server.login('MEDICO', '123456')).status, 401);
  const ok = await server.login('ADMIN');
  assert.equal(ok.status, 200);
  assert.match(ok.cookies.join('\n'), /Secure/i);
  assert.equal((await server.request('/api/me', { cookie: ok.cookie })).status, 200);
  assert.equal((await server.request('/api/auth/demo-admin-shortcut', { method: 'POST' })).status, 404);
});

test('na Vercel os dados vão para a pasta temporária e a sessão vale em qualquer instância', async t => {
  const first = await startExposed(t, { vercel: true });
  const second = await startExposed(t, { vercel: true });
  assert.ok(existsSync(path.join(first.dataDir, 'db.json')));
  const login = await first.login('ATENDIMENTO');
  assert.equal(login.status, 200);
  assert.match(login.cookies.join('\n'), /Secure/i);
  assert.equal((await first.login('ADMIN', '123456')).status, 401, 'com variáveis, a senha padrão não entra');
  const elsewhere = await second.request('/api/me', { cookie: login.cookie });
  assert.equal(elsewhere.status, 200);
  assert.equal(elsewhere.data.user.username, 'ATENDIMENTO');
  const created = await second.request('/api/patients', { method: 'POST', cookie: login.cookie, body: { name: 'Pessoa Fictícia', cpf: cpf(1) } });
  assert.equal(created.status, 201);
  const forged = login.cookie.replace(/sentinela=[^;]+/, `sentinela=${Buffer.from(JSON.stringify({ user: { id: 'prof-demo-admin', role: 'admin', type: 'professional' } })).toString('base64')}`);
  assert.equal((await second.request('/api/me', { cookie: forged })).status, 401, 'cookie alterado é recusado');
  const out = await second.request('/api/auth/logout', { method: 'POST', cookie: login.cookie });
  assert.equal(out.status, 200);
  assert.match(out.cookies.join('\n'), /sentinela=;.*expires=Thu, 01 Jan 1970/i);
  assert.deepEqual((await first.request('/api/config')).data, { temporaryData: true });
});

test('tentativas repetidas de senha são bloqueadas', async t => {
  const { request } = await startServer(t);
  const attempt = (username, password) => request('/api/auth/professional-login', { method: 'POST', body: { username, password } });
  for (let i = 0; i < 10; i++) assert.equal((await attempt('ADMIN', `errada${i}`)).status, 401);
  assert.equal((await attempt('ADMIN', 'errada')).status, 429);
  assert.equal((await attempt('ADMIN', '123456')).status, 429, 'nem a senha certa passa durante o bloqueio');
  assert.equal((await attempt('MEDICO', '123456')).status, 200, 'outra conta continua liberada');
  const burst = await Promise.all(Array.from({ length: 60 }, (_, i) => attempt(`ALEATORIO${i}`, 'x')));
  assert.ok(burst.some(r => r.status === 429), 'muitos usuários a partir do mesmo endereço também são contidos');
});

test('logins corretos não consomem o limite', async t => {
  const { request } = await startServer(t);
  for (let i = 0; i < 25; i++) {
    assert.equal((await request('/api/auth/professional-login', { method: 'POST', body: { username: 'ADMIN', password: '123456' } })).status, 200, `login ${i}`);
  }
});

test('cada login troca o identificador de sessão', async t => {
  const { request } = await startServer(t);
  const login = (username, cookie) => request('/api/auth/professional-login', { method: 'POST', body: { username, password: '123456' }, cookie });
  const first = await login('MEDICO');
  const second = await login('ADMIN', first.cookie);
  assert.ok(second.cookie);
  assert.notEqual(second.cookie, first.cookie);
  assert.equal((await request('/api/me', { cookie: first.cookie })).status, 401);
});

test('a TV exige acesso e mostra apenas o nome abreviado', async t => {
  const { request, login } = await startServer(t);
  const staff = await login('ATENDIMENTO');
  const patient = await request('/api/patients', { method: 'POST', cookie: staff, body: { name: 'Maria Aparecida de Teste Nascimento', cpf: cpf(2) } });
  await request('/api/calls', { method: 'POST', cookie: staff, body: { patientId: patient.data.id, destination: 'Consultório 01' } });
  assert.equal((await request('/api/calls/latest')).status, 401);
  assert.equal((await request('/api/calls/latest', { cookie: await login('ALMOXARIFADO') })).status, 403);
  const calls = await request('/api/calls/latest', { cookie: staff });
  assert.equal(calls.status, 200);
  assert.deepEqual(Object.keys(calls.data[0]).sort(), ['calledAt', 'code', 'destination', 'id', 'patientName']);
  assert.equal(calls.data[0].patientName, 'Maria N.');
  assert.deepEqual((await request('/api/config')).data, { temporaryData: false });
});

test('requisições malformadas não expõem o servidor', async t => {
  const { request, login } = await startServer(t);
  const empty = await request('/api/auth/professional-login', { method: 'POST' });
  assert.equal(empty.status, 401);
  const admin = await login('ADMIN');
  for (const url of ['/api/patients', '/api/professionals', '/api/queue', '/api/inventory/items']) {
    const response = await request(url, { method: 'POST', cookie: admin });
    assert.ok(response.status >= 400 && response.status < 500, `${url} ${response.status}`);
  }
});

test('JSON quebrado devolve erro simples e as respostas trazem cabeçalhos de proteção', async t => {
  const { base } = await startServer(t);
  const response = await fetch(`${base}/api/patients`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' });
  assert.equal(response.status, 400);
  const text = await response.text();
  assert.doesNotMatch(text, /node_modules|server.js/);
  assert.ok(JSON.parse(text).error);
  assert.equal(response.headers.get('x-powered-by'), null);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('por padrão o servidor local só atende o próprio computador', async t => {
  const external = Object.values(networkInterfaces()).flat().find(i => i && i.family === 'IPv4' && !i.internal);
  if (!external) return t.skip('sem interface de rede');
  const temp = await mkdtemp(path.join(tmpdir(), 'sentinela-local-'));
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], { cwd: root, env: cleanEnv({ SENTINELA_DATA_DIR: temp, PORT: String(port) }), stdio: 'ignore' });
  t.after(async () => { child.kill(); await new Promise(resolve => child.once('exit', resolve)); await rm(temp, { recursive: true, force: true }); });
  let ready = false;
  for (let i = 0; i < 100 && !ready; i++) {
    try { ready = (await fetch(`http://127.0.0.1:${port}/api/doctors`)).ok; } catch {}
    if (!ready) await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(ready);
  await assert.rejects(fetch(`http://${external.address}:${port}/api/doctors`, { signal: AbortSignal.timeout(2000) }));
});

test('os médicos de demonstração não usam números de registro com aparência real', async t => {
  const { request } = await startServer(t);
  const doctors = (await request('/api/doctors')).data;
  assert.equal(doctors.length, 21);
  for (const doctor of doctors) {
    assert.match(doctor.crm, /^CRM\/DEMO \d{6}$/, doctor.name);
    assert.equal(doctor.rqe, 'DEMO', doctor.name);
  }
});

test('a tela de login não divulga senhas e a TV explica quando falta acesso', async () => {
  const html = readFileSync(path.join(root, 'public/index.html'), 'utf8');
  assert.doesNotMatch(html, /123456/);
  assert.match(html, /id="demo-banner"[^>]*hidden/);
  const elements = {};
  const context = vm.createContext({
    document: { getElementById: id => (elements[id] ||= { textContent: '', innerHTML: '', classList: { add() {}, remove() {} } }) },
    fetch: async () => ({ ok: false, status: 401, json: async () => ({ error: 'Não autenticado.' }) }),
    setInterval() {}, Intl
  });
  vm.runInContext(readFileSync(path.join(root, 'public/tv.js'), 'utf8'), context);
  await vm.runInContext('loadCalls()', context);
  assert.match(elements['call-name'].textContent, /Entre no SENTINELA/);
});
