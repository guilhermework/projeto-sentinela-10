const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdtemp, readFile, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const net = require('node:net');
const path = require('node:path');

// Sobe o servidor com um banco temporário e devolve atalhos para os testes.
async function startServer(t) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'sentinela-test-'));
  const listener = net.createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, PORT: String(port), SENTINELA_DATA_DIR: dataDir, SESSION_SECRET: 'test-only-secret' },
    stdio: 'ignore'
  });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise(resolve => child.once('exit', resolve));
    }
    await rm(dataDir, { recursive: true, force: true });
  });

  let ready = false;
  for (let i = 0; i < 100; i++) {
    try {
      ready = (await fetch(`${base}/api/doctors`)).ok;
      if (ready) break;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(ready, 'Servidor de testes deve iniciar');

  async function request(url, { method = 'GET', body, cookie } = {}) {
    const response = await fetch(`${base}${url}`, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
    return { status: response.status, data: await response.json(), cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }
  const login = async username => (await request('/api/auth/professional-login', { method: 'POST', body: { username, password: '123456' } })).cookie;
  const dbFile = path.join(dataDir, 'db.json');
  const readDb = async () => JSON.parse(await readFile(dbFile, 'utf8'));
  const writeDb = db => writeFile(dbFile, JSON.stringify(db, null, 2));
  return { base, request, login, readDb, writeDb };
}

// CPF fictício com dígitos verificadores corretos.
function cpf(seed) {
  let digits = String(100000000 + seed);
  for (const size of [9, 10]) {
    let sum = 0;
    for (let i = 0; i < size; i++) sum += Number(digits[i]) * (size + 1 - i);
    digits += String((sum * 10) % 11 % 10);
  }
  return digits;
}

// Data (AAAA-MM-DD) no fuso do hospital, deslocada em dias a partir de hoje.
function day(offset = 0) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' }).format(new Date(Date.now() + offset * 86400000));
}

module.exports = { startServer, cpf, day };
