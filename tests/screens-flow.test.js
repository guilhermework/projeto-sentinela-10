const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadApp } = require('./load-app');

const attack = '<img src=x onerror=alert(1)>';
const patient = { id: 'p1', name: 'Paciente Um', cpf: '12345678909', address: {} };
const doctors = [
  { id: 'doc-a', name: 'Médica Consulta', specialty: 'Pediatria', type: 'consulta' },
  { id: 'doc-b', name: 'Cirurgião Teste', specialty: 'Cirurgia Geral', type: 'cirurgia' }
];
const exams = [{ id: 'exam-1', name: 'Exame Um', category: 'Imagem', doctorIds: ['doc-a'] }];
const common = {
  '/api/doctors': { body: doctors },
  '/api/exams': { body: exams },
  '/api/patients': { body: [patient] },
  '/api/admin/stats': { body: {} },
  '/api/inventory/stats': { body: {} }
};
const html = (app, selector = '#main-content') => app.elements[selector].innerHTML;
const signIn = (app, role) => app.run(`state.role = '${role}'; state.user = { id: 'u', role: '${role}', username: 'USUARIO', displayName: 'Pessoa Logada', active: true }`);

const queue = [
  { id: 'q1', code: 'VERDE-1', priority: 'verde', stage: 'aguardando_medico', createdAt: '2026-01-01T08:00:00Z' },
  { id: 'q2', code: 'AZUL', priority: 'azul', stage: 'aguardando_triagem', createdAt: '2026-01-01T07:00:00Z' },
  { id: 'q3', code: 'VERMELHO', priority: 'vermelho', stage: 'em_consulta', createdAt: '2026-01-01T10:00:00Z' },
  { id: 'q4', code: 'FINALIZADO', priority: 'vermelho', stage: 'finalizado', createdAt: '2026-01-01T06:00:00Z' },
  { id: 'q5', code: 'VERDE-0', priority: 'verde', stage: 'chamado', createdAt: '2026-01-01T07:30:00Z' },
  { id: 'q6', code: 'AMARELO', priority: 'amarelo', stage: 'aguardando_triagem', createdAt: '2026-01-01T11:00:00Z' }
].map(q => ({ ...q, patientId: q.id, patient: { name: q.code } }));

function rows(table) {
  return [...table.matchAll(/<tr><td><strong>([^<]+)<\/strong>.*?<\/tr>/gs)].map(m => ({ code: m[1], html: m[0] }));
}

test('a fila é ordenada por risco, depois por chegada, com finalizados no fim', () => {
  const app = loadApp();
  const table = app.run(`queueTable(${JSON.stringify(queue)})`);
  assert.deepEqual(rows(table).map(r => r.code), ['VERMELHO', 'AMARELO', 'VERDE-0', 'VERDE-1', 'AZUL', 'FINALIZADO']);
});

test('cada perfil vê as ações da fila que fazem sentido para a etapa', () => {
  const app = loadApp();
  const actions = mode => Object.fromEntries(rows(app.run(`queueTable(${JSON.stringify(queue)}, '${mode}')`)).map(r => [
    r.code,
    [...r.html.matchAll(/data-action="([^"]+)"(?:[^>]*data-stage="([^"]+)")?/g)].map(m => m[2] || m[1]).join(',')
  ]));
  assert.equal(actions('triagem')['AMARELO'], 'triage-patient');
  assert.equal(actions('service')['VERDE-1'], 'call-patient,finalizado');
  assert.equal(actions('service')['VERMELHO'], 'finalizado');
  assert.equal(actions('doctor')['VERDE-1'], 'call-patient,em_consulta');
  assert.equal(actions('doctor')['VERMELHO'], 'finalizado');
  assert.equal(actions('admin')['VERDE-1'], 'call-patient,em_consulta,finalizado');
  for (const mode of ['service', 'doctor', 'admin']) assert.equal(actions(mode)['FINALIZADO'], '', mode);
});

test('finalizar pede confirmação; iniciar a consulta envia a etapa', async () => {
  const app = loadApp();
  signIn(app, 'medico');
  const click = (id, stage) => app.run(`handleMainClick({ target: { closest: selector => selector === '[data-action="queue-stage"]' ? { dataset: { id: '${id}', stage: '${stage}' } } : null } })`);
  const patches = () => app.events.requests.filter(r => r.method === 'PATCH');
  app.events.confirmAnswer = false;
  await click('q1', 'finalizado');
  assert.equal(app.events.confirms.length, 1);
  assert.equal(patches().length, 0);
  await click('q1', 'em_consulta');
  assert.deepEqual(patches(), [{ url: '/api/queue/q1', method: 'PATCH', body: { stage: 'em_consulta' } }]);
});

const triageRecord = {
  id: 't1', patientId: 'p1', patient, priority: 'vermelho', createdAt: '2026-01-02T12:00:00Z',
  bloodPressure: '120/80', heartRate: '81', respiratoryRate: '17', temperature: '36,6', saturation: '97', weight: '72', height: '171',
  allergies: `Dipirona ${attack}`, complaint: 'Queixa registrada', symptoms: 'Sintoma registrado', observations: 'Observação registrada'
};

test('a triagem mostra alergias na lista e todos os dados no detalhe', () => {
  const app = loadApp();
  const table = app.run(`triageTable([${JSON.stringify(triageRecord)}])`);
  assert.match(table, /Dipirona/);
  assert.match(table, /data-action="view-triage" data-id="t1"/);
  assert.doesNotMatch(table, /<img/);
  app.run(`state.triage = [${JSON.stringify(triageRecord)}]; showTriageDetails('t1')`);
  const detail = html(app, '#modal-body');
  for (const value of ['120/80', '81', '17', '36,6', '97', '72', '171', 'Dipirona', 'Queixa registrada', 'Sintoma registrado', 'Observação registrada']) {
    assert.ok(detail.includes(value), value);
  }
  assert.doesNotMatch(detail, /<img/);
});

test('o aviso de alergias não transforma falta de registro em ausência de alergia', () => {
  const app = loadApp();
  const notice = (records, id = 'p1') => app.run(`allergyNotice(${JSON.stringify(records)}, '${id}')`);
  const found = notice([triageRecord, { ...triageRecord, id: 't2', allergies: 'Látex' }, { ...triageRecord, id: 't3', allergies: '' }]);
  assert.match(found, /role="alert"/);
  assert.match(found, /Dipirona/);
  assert.match(found, /Látex/);
  assert.doesNotMatch(found, /<img/);
  assert.match(notice([triageRecord], 'outro'), /Nenhuma alergia registrada.*[Cc]onfirme/s);
  assert.match(notice(null), /Não foi possível consultar.*[Cc]onfirme/s);
  assert.equal(notice([triageRecord], ''), '');
});

test('prescrição e consulta médica exibem as alergias, inclusive quando a busca falha', async () => {
  const app = loadApp({ '/api/triage': { body: [triageRecord] } });
  app.run(`state.patients = [${JSON.stringify(patient)}]`);
  await app.run(`openMedicalRecordModal('p1')`);
  assert.match(html(app, '#modal-body'), /Dipirona/);
  await app.run(`openPrescriptionModal()`);
  assert.match(html(app, '#modal-body'), /id="rx-allergies"/);
  app.run(`showPrescriptionAllergies('p1')`);
  assert.match(html(app, '#rx-allergies'), /Dipirona/);

  const offline = loadApp({ '/api/triage': { status: 500, body: {} } });
  offline.run(`state.patients = [${JSON.stringify(patient)}]`);
  await offline.run(`openMedicalRecordModal('p1')`);
  assert.match(html(offline, '#modal-body'), /Não foi possível consultar/);
});

test('a classificação de risco da triagem começa sem marcação e é obrigatória', () => {
  const app = loadApp();
  const radios = app.run('triageFormHtml()').match(/<input type="radio"[^>]*>/g);
  assert.equal(radios.length, 4);
  for (const radio of radios) {
    assert.doesNotMatch(radio, /checked/);
    assert.match(radio, /required/);
  }
});

test('todos os itens de menu abrem uma tela', async () => {
  const app = loadApp(common);
  const menus = JSON.parse(app.run('JSON.stringify(menuByRole)'));
  for (const [role, items] of Object.entries(menus)) {
    signIn(app, role);
    for (const [view] of [...items, ['profile']]) {
      await app.run(`navigate('${view}')`);
      assert.doesNotMatch(html(app), /Página não encontrada|Não foi possível carregar|class="skeleton"/, `${role}: ${view}`);
    }
  }
  const admin = menus.admin.map(([view]) => view);
  for (const view of ['inventory-stock', 'inventory-entry', 'inventory-exit', 'inventory-requests', 'inventory-suppliers', 'inventory-history']) {
    assert.ok(admin.includes(view), view);
  }
  assert.ok(menus.medico.some(([view]) => view === 'doctor-queue'));
});

test('cada função prometida tem um botão na tela do perfil autorizado', async () => {
  const app = loadApp(common);
  const open = async (role, view) => { signIn(app, role); await app.run(`navigate('${view}')`); return html(app); };
  for (const [role, view] of [['atendimento', 'service-appointments'], ['admin', 'admin-appointments']]) {
    assert.match(await open(role, view), /data-action="new-appointment"/, view);
  }
  for (const [role, view] of [['medico', 'doctor-exams'], ['admin', 'admin-exams']]) assert.match(await open(role, view), /data-action="new-exam"/, view);
  for (const [role, view] of [['medico', 'doctor-surgeries'], ['admin', 'admin-surgeries']]) assert.match(await open(role, view), /data-action="new-surgery"/, view);
  for (const [role, view] of [['atendimento', 'service-donations'], ['admin', 'admin-donations']]) assert.match(await open(role, view), /id="donation-form"/, view);
  for (const role of ['medico', 'admin']) assert.match(await open(role, 'patients'), /data-action="view-chart"/, role);
  assert.doesNotMatch(await open('atendimento', 'service-patients'), /data-action="view-chart"/);
  assert.match(await open('triagem', 'profile'), /Pessoa Logada/);
});

test('os formulários de agendamento oferecem os profissionais corretos', async () => {
  const app = loadApp(common);
  signIn(app, 'admin');
  await app.run('openAppointmentModal()');
  let form = html(app, '#modal-body');
  assert.match(form, /id="appointment-form"/);
  assert.match(form, /Médica Consulta/);
  assert.doesNotMatch(form, /Cirurgião Teste/);
  assert.match(form, /Paciente Um/);
  await app.run('openSurgeryModal()');
  form = html(app, '#modal-body');
  assert.match(form, /id="surgery-request-form"/);
  assert.match(form, /Cirurgião Teste/);
  assert.doesNotMatch(form, /Médica Consulta/);
  await app.run('openExamModal()');
  assert.match(html(app, '#modal-body'), /id="exam-booking-form".*Exame Um/s);
});

test('o prontuário reúne apenas os registros do paciente, sem virar código', async () => {
  const record = { id: 'r1', patientId: 'p1', createdAt: '2026-01-03T12:00:00Z', complaint: `Queixa do prontuário ${attack}`, diagnosis: 'Diagnóstico anotado', conduct: 'Conduta anotada' };
  const prescription = { id: 'x1', patientId: 'p1', createdAt: '2026-01-03T13:00:00Z', items: [null, { medication: 'Remédio anotado', dose: attack }], notes: 'Nota da receita' };
  const app = loadApp({
    '/api/triage': { body: [triageRecord, { ...triageRecord, patientId: 'p2', complaint: 'De outra pessoa' }] },
    '/api/medical-records': { body: [record, { ...record, patientId: 'p2', diagnosis: 'Alheio' }] },
    '/api/prescriptions': { body: [prescription] }
  });
  signIn(app, 'medico');
  app.run(`state.patients = [${JSON.stringify(patient)}]`);
  await app.run(`openPatientChart('p1')`);
  const chart = html(app, '#modal-body');
  for (const value of ['Paciente Um', 'Dipirona', 'Queixa do prontuário', 'Diagnóstico anotado', 'Conduta anotada', 'Remédio anotado', 'Nota da receita', 'Queixa registrada']) {
    assert.ok(chart.includes(value), value);
  }
  assert.doesNotMatch(chart, /De outra pessoa|Alheio|<img/);
});

test('doações e consultas não transformam dados gravados em HTML', async () => {
  const hostile = { date: attack, time: attack, unit: attack, status: attack, patient: { name: attack }, doctor: { name: attack, specialty: attack } };
  const app = loadApp({ ...common, '/api/blood-donations': { body: [hostile] }, '/api/appointments': { body: [hostile] } });
  signIn(app, 'atendimento');
  for (const view of ['service-donations', 'service-appointments']) {
    await app.run(`navigate('${view}')`);
    assert.match(html(app), /<table>/, view);
    assert.doesNotMatch(html(app), /<img/, view);
  }
});
