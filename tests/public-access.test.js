const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdtemp, mkdir, readFile, readdir, writeFile, rm } = require('node:fs/promises');
const { tmpdir, networkInterfaces } = require('node:os');
const { existsSync, readFileSync } = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const bcrypt = require('bcryptjs');
const { startServer, cpf } = require('./helpers');
const { loadApp } = require('./load-app');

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
  async function request(url, { method = 'GET', body, cookie, headers: extra = {} } = {}) {
    const response = await fetch(`${base}${url}`, {
      method,
      headers: { 'X-Forwarded-Proto': 'https', ...extra, ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
    const cookies = response.headers.getSetCookie();
    return { status: response.status, data: await response.json(), cookies, cookie: cookies.map(c => c.split(';')[0]).join('; '), headers: response.headers };
  }
  const login = (username, password = PASSWORD, cookie) => request('/api/auth/professional-login', { method: 'POST', body: { username, password }, cookie });
  const readDb = async () => JSON.parse(await readFile(path.join(dataDir, 'db.json'), 'utf8'));
  // O atalho é chamado pelo navegador com a origem da própria página.
  const shortcut = (origin = `https://127.0.0.1:${port}`, site = 'same-origin') => request('/api/auth/demo-admin-shortcut', { method: 'POST', headers: { Origin: origin, 'Sec-Fetch-Site': site } });
  return { request, login, shortcut, readDb, dataDir };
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

test('sem variáveis o sistema abre em produção com a senha de demonstração', async t => {
  const server = await startExposed(t, { env: { SESSION_SECRET: '', DEMO_PASSWORD: '' } });
  assert.equal((await server.login('ADMIN', '123456')).status, 200);
});

test('a proteção opcional por senha própria exige as duas variáveis fortes', async () => {
  for (const exposure of [{ NODE_ENV: 'production' }, { VERCEL: '1' }]) {
    for (const [env, missing] of [
      [{ DEMO_PASSWORD: PASSWORD }, /SESSION_SECRET/],
      [{ DEMO_PASSWORD: PASSWORD, SESSION_SECRET: 'curto' }, /SESSION_SECRET/],
      [{ DEMO_PASSWORD: 'curta', SESSION_SECRET: SECRET }, /DEMO_PASSWORD/]
    ]) {
      const result = await exitOf({ ...exposure, ...env });
      assert.notEqual(result.code, 0, JSON.stringify({ ...exposure, ...env }));
      assert.match(result.output, missing);
    }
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
  assert.equal((await second.request('/api/calls/latest')).status, 200);
  assert.deepEqual((await second.request('/api/config')).data, { temporaryData: true, defaultPassword: true });
});

test('na demonstração aberta da Vercel o atalho entra como Admin, só a partir da própria página', async t => {
  const open = { vercel: true, env: { SESSION_SECRET: '', DEMO_PASSWORD: '' } };
  const first = await startExposed(t, open);
  const second = await startExposed(t, open);
  const entered = await first.shortcut();
  assert.equal(entered.status, 200);
  assert.equal(entered.data.user.role, 'admin');
  assert.equal(entered.data.user.passwordHash, undefined);
  assert.equal((await second.request('/api/professionals', { cookie: entered.cookie })).status, 200);
  assert.equal((await first.shortcut('https://outro-site.example', 'cross-site')).status, 403);
  assert.equal((await first.shortcut('https://outro-site.example', 'same-origin')).status, 403);
});

test('com senha própria o atalho fica desligado na Vercel e em produção', async t => {
  for (const vercel of [true, false]) {
    const server = await startExposed(t, { vercel, env: { DEMO_ADMIN_SHORTCUT: '1' } });
    assert.equal((await server.shortcut()).status, 404, `vercel: ${vercel}`);
  }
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
  assert.deepEqual((await first.request('/api/config')).data, { temporaryData: true, defaultPassword: false });
});

test('várias senhas erradas não bloqueiam o login', async t => {
  const { request } = await startServer(t);
  const attempt = password => request('/api/auth/professional-login', { method: 'POST', body: { username: 'ADMIN', password } });
  for (let i = 0; i < 60; i++) assert.equal((await attempt(`errada${i}`)).status, 401, `tentativa ${i}`);
  assert.equal((await attempt('123456')).status, 200);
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

test('a TV mostra as chamadas sem login e com o nome completo', async t => {
  const { request, login } = await startServer(t);
  const staff = await login('ATENDIMENTO');
  const patient = await request('/api/patients', { method: 'POST', cookie: staff, body: { name: 'Maria Aparecida de Teste Nascimento', cpf: cpf(2) } });
  await request('/api/calls', { method: 'POST', cookie: staff, body: { patientId: patient.data.id, destination: 'Consultório 01' } });
  for (const cookie of [undefined, await login('ALMOXARIFADO')]) {
    const calls = await request('/api/calls/latest', { cookie });
    assert.equal(calls.status, 200);
    assert.equal(calls.data[0].patientName, 'Maria Aparecida de Teste Nascimento');
  }
  assert.deepEqual((await request('/api/config')).data, { temporaryData: false, defaultPassword: true });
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

test('o servidor local atende outros aparelhos da rede', async t => {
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
  assert.equal((await fetch(`http://${external.address}:${port}/api/doctors`, { signal: AbortSignal.timeout(2000) })).status, 200);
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

test('a tela de login mostra as contas de demonstração', () => {
  const html = readFileSync(path.join(root, 'public/index.html'), 'utf8');
  for (const user of ['MEDICO', 'ATENDIMENTO', 'TRIAGEM', 'ALMOXARIFADO', 'ADMIN']) assert.ok(html.includes(`${user} / 123456`), user);
  assert.match(html, /id="demo-banner"[^>]*hidden/);
});

test('as contas de demonstração somem quando há senha própria', async () => {
  for (const [defaultPassword, hidden] of [[true, false], [false, true]]) {
    const app = loadApp({ '/api/config': { body: { temporaryData: true, defaultPassword } } });
    const toggles = {};
    app.run(`document.querySelector('#demo-accounts')`).classList.toggle = (name, force) => { toggles[name] = force; };
    await app.run('showDemoBanner()');
    assert.equal(toggles.hidden, hidden, `senha padrão: ${defaultPassword}`);
  }
});
