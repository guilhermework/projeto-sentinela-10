const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, cpf, day } = require('./helpers');

async function setup(t) {
  const server = await startServer(t);
  const cookies = {};
  for (const user of ['ADMIN', 'MEDICO', 'ATENDIMENTO', 'TRIAGEM', 'ALMOXARIFADO']) cookies[user] = await server.login(user);
  const post = (url, body, user = 'ADMIN') => server.request(url, { method: 'POST', body, cookie: cookies[user] });
  const patch = (url, body, user = 'ADMIN') => server.request(url, { method: 'PATCH', body, cookie: cookies[user] });
  let seed = 0;
  const newPatient = async (extra = {}) => {
    seed += 1;
    const created = await post('/api/patients', { name: `Paciente ${seed}`, cpf: cpf(seed), ...extra });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    return created.data;
  };
  return { ...server, cookies, post, patch, newPatient };
}

async function expectStatus(promise, status, label) {
  const response = await promise;
  assert.equal(response.status, status, `${label}: ${JSON.stringify(response.data)}`);
  return response.data;
}

test('fila e triagem trabalham juntas', async t => {
  const { post, patch, newPatient, readDb } = await setup(t);
  const queueItem = async id => (await readDb()).queue.find(q => q.id === id);

  await t.test('a triagem atualiza prioridade, etapa e destino na fila', async () => {
    const patient = await newPatient();
    const item = await expectStatus(post('/api/queue', { patientId: patient.id }, 'ATENDIMENTO'), 201, 'entrada na fila');
    await expectStatus(post('/api/triage', { patientId: patient.id, priority: 'vermelho' }, 'TRIAGEM'), 201, 'triagem');
    const stored = await queueItem(item.id);
    assert.deepEqual([stored.priority, stored.stage, stored.destination], ['vermelho', 'aguardando_medico', 'Consultório']);
  });

  await t.test('reavaliação durante a consulta muda só a prioridade', async () => {
    const patient = await newPatient();
    const item = await expectStatus(post('/api/queue', { patientId: patient.id }), 201, 'fila');
    await expectStatus(patch(`/api/queue/${item.id}`, { stage: 'em_consulta', destination: 'Consultório 02' }, 'MEDICO'), 200, 'iniciar');
    await expectStatus(post('/api/triage', { patientId: patient.id, priority: 'amarelo' }, 'TRIAGEM'), 201, 'triagem');
    const stored = await queueItem(item.id);
    assert.deepEqual([stored.priority, stored.stage, stored.destination], ['amarelo', 'em_consulta', 'Consultório 02']);
  });

  await t.test('o paciente não entra duas vezes na fila, mas volta depois de finalizado', async () => {
    const patient = await newPatient();
    const item = await expectStatus(post('/api/queue', { patientId: patient.id }), 201, 'primeira entrada');
    await expectStatus(post('/api/queue', { patientId: patient.id }), 409, 'duplicada');
    await expectStatus(patch(`/api/queue/${item.id}`, { stage: 'finalizado' }, 'ATENDIMENTO'), 200, 'finalizar');
    await expectStatus(patch(`/api/queue/${item.id}`, { stage: 'em_consulta' }), 409, 'reabrir finalizado');
    await expectStatus(post('/api/queue', { patientId: patient.id }), 201, 'novo atendimento');
  });

  await t.test('entradas simultâneas do mesmo paciente geram um único registro', async () => {
    const patient = await newPatient();
    const responses = await Promise.all([1, 2, 3].map(() => post('/api/queue', { patientId: patient.id })));
    assert.deepEqual(responses.map(r => r.status).sort(), [201, 409, 409]);
  });

  await t.test('a fila recusa prioridade, etapa e destino desconhecidos', async () => {
    const patient = await newPatient();
    for (const bad of [{ priority: 'roxo' }, { stage: 'qualquer' }, { stage: 'finalizado' }, { stage: 'em_consulta' }, { destination: { a: 1 } }]) {
      await expectStatus(post('/api/queue', { patientId: patient.id, ...bad }), 400, `entrada ${JSON.stringify(bad)}`);
    }
    const item = await expectStatus(post('/api/queue', { patientId: patient.id }), 201, 'fila');
    for (const bad of [{ priority: 'roxo' }, { stage: { a: 1 } }, { stage: '' }, { destination: '' }, { destination: ['x'] }]) {
      await expectStatus(patch(`/api/queue/${item.id}`, bad), 400, `alteração ${JSON.stringify(bad)}`);
    }
    assert.deepEqual([(await queueItem(item.id)).priority, (await queueItem(item.id)).stage], ['verde', 'aguardando_triagem']);
  });

  await t.test('a chamada preserva o paciente no fluxo correto', async () => {
    const patient = await newPatient();
    const item = await expectStatus(post('/api/queue', { patientId: patient.id }), 201, 'fila');
    const call = destination => expectStatus(post('/api/calls', { patientId: patient.id, destination }, 'MEDICO'), 201, destination);
    await call('Triagem');
    assert.equal((await queueItem(item.id)).stage, 'em_triagem');
    await call('Sala de triagem 2');
    assert.equal((await queueItem(item.id)).stage, 'em_triagem');
    await call('Consultório 01');
    assert.equal((await queueItem(item.id)).stage, 'chamado');
    await patch(`/api/queue/${item.id}`, { stage: 'em_consulta' });
    await call('Raio-X');
    const stored = await queueItem(item.id);
    assert.deepEqual([stored.stage, stored.destination], ['em_consulta', 'Consultório 01']);
  });
});

test('triagem exige paciente, classificação e sinais vitais plausíveis', async t => {
  const { post, newPatient, readDb } = await setup(t);
  const patient = await newPatient();
  const triage = body => post('/api/triage', { patientId: patient.id, priority: 'verde', ...body }, 'TRIAGEM');

  await expectStatus(triage({ patientId: 'nao-existe' }), 404, 'paciente inexistente');
  for (const priority of [undefined, '', 'roxo']) await expectStatus(triage({ priority }), 400, `prioridade ${priority}`);
  for (const bad of [
    { temperature: 'banana' }, { temperature: '365' }, { heartRate: '-1' }, { heartRate: '900' }, { respiratoryRate: '500' },
    { saturation: '101' }, { weight: '0' }, { height: '1,70' }, { bloodPressure: '120' }, { bloodPressure: '80/120' }, { bloodPressure: 'alta' }
  ]) await expectStatus(triage(bad), 400, JSON.stringify(bad));
  assert.equal((await readDb()).triageRecords.length, 0);

  await expectStatus(triage({}), 201, 'sinais em branco');
  await expectStatus(triage({ bloodPressure: '120/80', heartRate: '80', respiratoryRate: '16', temperature: '36,5', saturation: '98%', weight: '70.5', height: '170', allergies: 'Dipirona' }), 201, 'sinais comuns');
  await expectStatus(triage({ priority: 'vermelho', bloodPressure: '0/0', heartRate: '0', respiratoryRate: '0', temperature: '32', saturation: '40' }), 201, 'valores extremos de emergência');
  assert.equal((await readDb()).triageRecords[1].allergies, 'Dipirona');
});

test('cadastro de paciente valida CPF e nascimento e permite alteração parcial', async t => {
  const { post, patch, newPatient, readDb, writeDb } = await setup(t);
  for (const bad of ['00000000000', '11111111111', '12345678901', '123']) {
    await expectStatus(post('/api/patients', { name: 'Inválido', cpf: bad }), 400, `cpf ${bad}`);
  }
  for (const birthDate of ['2999-13-45', '2023-02-30', day(1), '1800-01-01', 'ontem']) {
    await expectStatus(post('/api/patients', { name: 'Inválido', cpf: cpf(900), birthDate }), 400, `nascimento ${birthDate}`);
  }

  await t.test('alterar um campo não apaga os outros', async () => {
    const patient = await newPatient({ email: 'a@exemplo.com', phone: '6199999', birthDate: '1990-05-10', gender: 'feminino', cep: '72800000', city: 'Valparaíso', state: 'GO', street: 'Rua A' });
    const updated = await expectStatus(patch(`/api/patients/${patient.id}`, { phone: '6188888' }), 200, 'parcial');
    assert.equal(updated.phone, '6188888');
    for (const key of ['name', 'cpf', 'email', 'birthDate', 'gender']) assert.equal(updated[key], patient[key], key);
    assert.deepEqual(updated.address, patient.address);
    const cleared = await expectStatus(patch(`/api/patients/${patient.id}`, { email: '', street: '' }), 200, 'limpar campos enviados');
    assert.deepEqual([cleared.email, cleared.address.street, cleared.address.city], ['', '', 'Valparaíso']);
    await expectStatus(patch(`/api/patients/${patient.id}`, { cpf: '00000000000' }), 400, 'troca por CPF inválido');
    await expectStatus(patch(`/api/patients/${patient.id}`, { name: '' }), 400, 'nome vazio');
  });

  await t.test('cadastro antigo com dados inválidos continua editável', async () => {
    const patient = await newPatient();
    const db = await readDb();
    Object.assign(db.patients.find(p => p.id === patient.id), { cpf: '00000000000', birthDate: '2999-13-45' });
    await writeDb(db);
    await expectStatus(patch(`/api/patients/${patient.id}`, { phone: '6177777' }), 200, 'telefone');
    await expectStatus(patch(`/api/patients/${patient.id}`, { cpf: '00000000000', birthDate: '2999-13-45', name: 'Novo nome' }), 200, 'formulário reenviado sem mudar os campos antigos');
    await expectStatus(patch(`/api/patients/${patient.id}`, { cpf: cpf(901), birthDate: '1980-01-01' }), 200, 'correção');
  });
});

test('agendamentos, prescrições e cobrança recusam dados inválidos', async t => {
  const { post, patch, newPatient, readDb, writeDb } = await setup(t);
  const patient = await newPatient();
  const base = { patientId: patient.id };

  await t.test('consulta', async () => {
    const good = { ...base, doctorId: 'doc-carlos', date: day(1), time: '09:00' };
    for (const bad of [{ date: '1990-01-01' }, { date: day(-1) }, { date: '2999-02-30' }, { time: '03:17' }, { doctorId: 'doc-andre' }]) {
      await expectStatus(post('/api/appointments', { ...good, ...bad }), 400, JSON.stringify(bad));
    }
    await expectStatus(post('/api/appointments', { ...good, doctorId: 'nao-existe' }), 404, 'médico inexistente');
    for (const amount of [-1, 'abc']) await expectStatus(post('/api/appointments', { ...good, amount }), 400, `valor ${amount}`);
    const db = await readDb();
    db.doctors.find(d => d.id === 'doc-mariana').active = false;
    await writeDb(db);
    await expectStatus(post('/api/appointments', { ...good, doctorId: 'doc-mariana' }), 400, 'médico inativo');
    const created = await expectStatus(post('/api/appointments', { ...good, date: day(0), amount: '150.50' }, 'ATENDIMENTO'), 201, 'hoje');
    await expectStatus(patch(`/api/appointments/${created.id}/status`, { status: 'roxo' }), 400, 'status');
    await expectStatus(patch(`/api/appointments/${created.id}/status`, { status: 'concluida' }), 200, 'status válido');
  });

  await t.test('exame', async () => {
    const good = { ...base, examId: 'exam-eco', date: day(2), time: '14:00' };
    for (const bad of [{ date: '' }, { date: day(-1) }, { time: '' }, { time: '23:59' }, { doctorId: 'doc-andre' }]) {
      await expectStatus(post('/api/exam-bookings', { ...good, ...bad }, 'MEDICO'), 400, JSON.stringify(bad));
    }
    const created = await expectStatus(post('/api/exam-bookings', good, 'MEDICO'), 201, 'exame');
    assert.equal(created.doctorId, 'doc-ricardo');
  });

  await t.test('cirurgia e doação', async () => {
    for (const preferredDate of ['', day(-1), 'amanhã']) {
      await expectStatus(post('/api/surgery-requests', { ...base, doctorId: 'doc-andre', preferredDate }, 'MEDICO'), 400, `cirurgia ${preferredDate}`);
    }
    await expectStatus(post('/api/surgery-requests', { ...base, doctorId: 'doc-andre', preferredDate: day(5), reason: 'Avaliar' }, 'MEDICO'), 201, 'cirurgia');
    for (const bad of [{ date: '' }, { date: day(-1) }, { time: '' }, { time: '99:99' }]) {
      await expectStatus(post('/api/blood-donations', { ...base, date: day(3), time: '08:00', ...bad }, 'ATENDIMENTO'), 400, `doação ${JSON.stringify(bad)}`);
    }
    await expectStatus(post('/api/blood-donations', { ...base, date: day(3), time: '08:00' }, 'ATENDIMENTO'), 201, 'doação');
  });

  await t.test('prescrição', async () => {
    const item = { medication: 'Medicamento teste', dose: '500 mg' };
    await expectStatus(post('/api/prescriptions', { items: [item] }, 'MEDICO'), 404, 'sem paciente');
    for (const items of [undefined, [], [null], ['x'], [{ medication: 'x' }], [{ dose: '1' }], [{ medication: ' ', dose: '1' }]]) {
      await expectStatus(post('/api/prescriptions', { ...base, items }, 'MEDICO'), 400, JSON.stringify(items));
    }
    const created = await expectStatus(post('/api/prescriptions', { ...base, items: [item] }, 'MEDICO'), 201, 'prescrição');
    assert.deepEqual(created.alerts, []);
    const long = await expectStatus(post('/api/prescriptions', { ...base, items: [{ ...item, dose: 'uma dose descrita de forma muito longa' }] }, 'MEDICO'), 201, 'dose longa');
    assert.equal(long.alerts.length, 1);
  });
});

test('os lotes acompanham o saldo do estoque', async t => {
  const { post, patch, readDb, writeDb } = await setup(t);
  const item = await expectStatus(post('/api/inventory/items', { name: 'Material com lote', quantity: 10, lot: 'L1', expiresAt: '2030-12-31' }), 201, 'material');
  const move = body => expectStatus(post('/api/inventory/movements', { itemId: item.id, ...body }), 201, JSON.stringify(body));
  const stock = async () => {
    const db = await readDb();
    const lots = {};
    for (const b of db.inventoryBatches.filter(b => b.itemId === item.id && b.quantity > 0)) lots[b.lot] = (lots[b.lot] || 0) + b.quantity;
    return { quantity: db.inventoryItems.find(x => x.id === item.id).quantity, lots };
  };

  await move({ type: 'entrada', quantity: 5, lot: 'L2', expiresAt: '2027-01-31' });
  const request = await expectStatus(post('/api/inventory/requests', { itemId: item.id, quantity: 7 }, 'TRIAGEM'), 201, 'solicitação');
  for (const status of ['aprovada', 'entregue']) await expectStatus(patch(`/api/inventory/requests/${request.id}/status`, { status }), 200, status);
  assert.deepEqual(await stock(), { quantity: 8, lots: { L1: 8 } }, 'a entrega consome primeiro o que vence antes');

  await move({ type: 'ajuste', newQuantity: 4 });
  assert.deepEqual(await stock(), { quantity: 4, lots: { L1: 4 } });
  await move({ type: 'ajuste', newQuantity: 9 });
  assert.deepEqual(await stock(), { quantity: 9, lots: { L1: 4, AJUSTE: 5 } });
  await move({ type: 'saida', quantity: 4 });
  assert.deepEqual(await stock(), { quantity: 5, lots: { AJUSTE: 5 } });

  const db = await readDb();
  db.inventoryBatches.push({ id: 'antigo', itemId: item.id, lot: 'DIVERGENTE', quantity: 50, expiresAt: '2026-12-31' });
  await writeDb(db);
  await move({ type: 'saida', quantity: 1 });
  const after = await stock();
  assert.equal(Object.values(after.lots).reduce((sum, n) => sum + n, 0), after.quantity, 'divergência antiga é corrigida na próxima saída');
});
