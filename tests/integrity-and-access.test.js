const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const net = require('node:net');
const path = require('node:path');

async function startServer(t) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'sentinela-integrity-test-'));
  const listener = net.createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, PORT: String(port), SENTINELA_DATA_DIR: dataDir, SESSION_SECRET: 'integrity-test-only-secret' },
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
  const readDb = async () => JSON.parse(await readFile(path.join(dataDir, 'db.json'), 'utf8'));
  return { request, login, readDb };
}

test('gravações simultâneas não apagam dados', async t => {
  const { request, login, readDb } = await startServer(t);
  const admin = await login('ADMIN');
  const newProfessional = username => request('/api/professionals', {
    method: 'POST', cookie: admin,
    body: { displayName: `Pessoa ${username}`, username, password: 'senhaDeTeste1', role: 'triagem' }
  });

  await t.test('profissionais criados ao mesmo tempo são todos gravados', async () => {
    const names = ['SIM0', 'SIM1', 'SIM2', 'SIM3', 'SIM4'];
    const responses = await Promise.all(names.map(newProfessional));
    assert.deepEqual(responses.map(r => r.status), [201, 201, 201, 201, 201]);
    const stored = (await readDb()).professionals.map(p => p.username);
    assert.deepEqual(names.filter(n => !stored.includes(n)), []);
  });

  await t.test('o mesmo usuário enviado ao mesmo tempo é criado uma única vez', async () => {
    const responses = await Promise.all([newProfessional('REPETIDO'), newProfessional('REPETIDO'), newProfessional('REPETIDO')]);
    assert.deepEqual(responses.map(r => r.status).sort(), [201, 409, 409]);
    assert.equal((await readDb()).professionals.filter(p => p.username === 'REPETIDO').length, 1);
  });

  await t.test('pacientes cadastrados durante a criação de um profissional permanecem', async () => {
    const creating = newProfessional('DURANTE');
    await new Promise(resolve => setTimeout(resolve, 5));
    const patients = await Promise.all([1, 2, 3].map(i => request('/api/patients', {
      method: 'POST', cookie: admin, body: { name: `Paciente ${i}`, cpf: `1000000000${i}` }
    })));
    await creating;
    const stored = (await readDb()).patients.map(p => p.id);
    assert.deepEqual(patients.filter(p => !stored.includes(p.data.id)), []);
  });

  await t.test('cada login simultâneo fica registrado na auditoria', async () => {
    const count = async () => (await readDb()).auditLogs.filter(l => l.action === 'login_profissional').length;
    const before = await count();
    await Promise.all(Array.from({ length: 10 }, () => login('MEDICO')));
    assert.equal(await count() - before, 10);
  });
});

test('dados de pacientes só chegam aos perfis assistenciais', async t => {
  const { request, login } = await startServer(t);
  const cookies = {};
  for (const user of ['ADMIN', 'MEDICO', 'ATENDIMENTO', 'TRIAGEM', 'ALMOXARIFADO']) cookies[user] = await login(user);

  const allowed = {
    '/api/appointments': ['ADMIN', 'MEDICO', 'ATENDIMENTO', 'TRIAGEM'],
    '/api/exam-bookings': ['ADMIN', 'MEDICO', 'ATENDIMENTO', 'TRIAGEM'],
    '/api/surgery-requests': ['ADMIN', 'MEDICO', 'ATENDIMENTO', 'TRIAGEM'],
    '/api/blood-donations': ['ADMIN', 'MEDICO', 'ATENDIMENTO', 'TRIAGEM'],
    '/api/prescriptions': ['ADMIN', 'MEDICO'],
    '/api/results': ['ADMIN', 'MEDICO']
  };
  for (const [url, users] of Object.entries(allowed)) {
    await t.test(url, async () => {
      for (const [user, cookie] of Object.entries(cookies)) {
        assert.equal((await request(url, { cookie })).status, users.includes(user) ? 200 : 403, `${user} em ${url}`);
      }
      assert.equal((await request(url)).status, 401);
    });
  }
});

test('status de cirurgia aceita apenas os valores do fluxo', async t => {
  const { request, login, readDb } = await startServer(t);
  const admin = await login('ADMIN');
  const doctor = await login('MEDICO');
  const patient = await request('/api/patients', { method: 'POST', cookie: admin, body: { name: 'Paciente Cirurgia', cpf: '20000000001' } });
  const surgery = await request('/api/surgery-requests', { method: 'POST', cookie: doctor, body: { patientId: patient.data.id, doctorId: 'doc-andre' } });
  const patch = status => request(`/api/surgery-requests/${surgery.data.id}/status`, { method: 'PATCH', cookie: doctor, body: { status } });

  for (const invalid of ['<img src=x onerror=alert(1)>', 'qualquer', '', undefined]) {
    assert.equal((await patch(invalid)).status, 400, `status ${invalid}`);
  }
  assert.equal((await readDb()).surgeryRequests[0].status, 'aguardando_avaliacao');
  for (const valid of ['exames_pre_operatorios', 'autorizada', 'agendamento_hospitalar', 'agendada', 'concluida', 'cancelada', 'aguardando_avaliacao']) {
    assert.equal((await patch(valid)).status, 200, `status ${valid}`);
  }
});

test('estoque rejeita quantidades inválidas e entrega repetida', async t => {
  const { request, login, readDb } = await startServer(t);
  const stock = await login('ALMOXARIFADO');
  const triage = await login('TRIAGEM');
  const post = (url, body, cookie = stock) => request(url, { method: 'POST', cookie, body });
  const item = (await post('/api/inventory/items', { name: 'Material de teste', quantity: '10', minStock: '', maxStock: '0' })).data;
  assert.equal(item.quantity, 10);
  const quantity = async () => (await readDb()).inventoryItems.find(x => x.id === item.id).quantity;

  await t.test('movimentações exigem número inteiro positivo', async () => {
    for (const type of ['entrada', 'saida', 'devolucao']) {
      for (const bad of ['abc', '', null, undefined, 0, -4, 1.5, true, [3]]) {
        assert.equal((await post('/api/inventory/movements', { itemId: item.id, type, quantity: bad })).status, 400, `${type} ${JSON.stringify(bad)}`);
      }
    }
    assert.equal(await quantity(), 10);
  });

  await t.test('ajuste exige contagem inteira e aceita zero', async () => {
    for (const bad of ['abc', '', null, undefined, -1, 2.5]) {
      assert.equal((await post('/api/inventory/movements', { itemId: item.id, type: 'ajuste', newQuantity: bad })).status, 400, `ajuste ${JSON.stringify(bad)}`);
    }
    assert.equal((await post('/api/inventory/movements', { itemId: item.id, type: 'ajuste', newQuantity: 0 })).status, 201);
    assert.equal(await quantity(), 0);
    assert.equal((await post('/api/inventory/movements', { itemId: item.id, type: 'entrada', quantity: '10' })).status, 201);
    assert.equal(await quantity(), 10);
  });

  await t.test('cadastro e solicitação recusam quantidades inválidas', async () => {
    for (const field of ['quantity', 'minStock', 'maxStock']) {
      for (const bad of ['abc', -1, 1.5]) {
        assert.equal((await post('/api/inventory/items', { name: 'Inválido', [field]: bad })).status, 400, `${field} ${bad}`);
      }
    }
    for (const bad of ['abc', '', null, 0, -2, 1.5]) {
      assert.equal((await post('/api/inventory/requests', { itemId: item.id, quantity: bad }, triage)).status, 400, `solicitação ${JSON.stringify(bad)}`);
    }
    assert.equal((await readDb()).inventoryRequests.length, 0);
  });

  await t.test('solicitação segue o fluxo e desconta o estoque uma única vez', async () => {
    const created = await post('/api/inventory/requests', { itemId: item.id, quantity: '3' }, triage);
    assert.equal(created.status, 201);
    const move = status => request(`/api/inventory/requests/${created.data.id}/status`, { method: 'PATCH', cookie: stock, body: { status } });
    assert.equal((await move('entregue')).status, 409, 'não entrega sem aprovação');
    assert.equal((await move('em_analise')).status, 200);
    assert.equal((await move('aprovada')).status, 200);
    assert.equal((await move('entregue')).status, 200);
    assert.equal(await quantity(), 7);
    for (const status of ['entregue', 'recusada', 'aprovada', 'em_analise']) {
      assert.equal((await move(status)).status, 409, `entregue -> ${status}`);
    }
    assert.equal(await quantity(), 7);
  });

  await t.test('solicitação recusada não volta ao fluxo', async () => {
    const created = await post('/api/inventory/requests', { itemId: item.id, quantity: 1 }, triage);
    const move = status => request(`/api/inventory/requests/${created.data.id}/status`, { method: 'PATCH', cookie: stock, body: { status } });
    assert.equal((await move('recusada')).status, 200);
    assert.equal((await move('aprovada')).status, 409);
  });
});
