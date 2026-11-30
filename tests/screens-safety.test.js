const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadApp } = require('./load-app');

const attack = '<img src=x onerror=alert(1)>';

test('datas só são exibidas quando têm o formato esperado', () => {
  const { run } = loadApp();
  assert.equal(run(`formatDate('2026-11-30')`), '30/11/2026');
  assert.equal(run(`formatDate('')`), '—');
  for (const bad of [attack, `${attack}-a-b`, `2026-11-${attack}`]) {
    assert.equal(run(`formatDate(${JSON.stringify(bad)})`), '—', bad);
  }
});

for (const [screen, url, record] of [
  ['renderDoctorExams', '/api/exam-bookings', { date: `${attack}-a-b`, status: attack, time: attack }],
  ['renderDoctorSurgeries', '/api/surgery-requests', { preferredDate: `${attack}-a-b`, status: attack, specialty: attack }]
]) {
  test(`${screen} não transforma dados gravados em HTML`, async () => {
    const { run, elements } = loadApp({ [url]: { body: [record] } });
    await run(`${screen}()`);
    const html = elements['#main-content'].innerHTML;
    assert.match(html, /<table>/);
    assert.doesNotMatch(html, /<img/);
  });
}

test('sair limpa o formulário de login e recarrega a página', async () => {
  const app = loadApp({ '/api/auth/logout': { body: { ok: true } } });
  app.run(`state.user = { id: 'x' }; state.patients = [{ name: 'Paciente' }]`);
  await app.run('doLogout()');
  assert.equal(app.events.resets, 1);
  assert.equal(app.events.reloads, 1);
  assert.equal(app.run('state.user'), null);
});

test('sessão expirada limpa o login e recarrega a página uma única vez', async () => {
  const app = loadApp({ '/api/patients': { status: 401, body: { error: 'Não autenticado.' } } });
  app.run(`state.user = { id: 'x' }`);
  await app.run(`Promise.allSettled([api('/api/patients'), api('/api/patients')])`);
  assert.equal(app.events.resets, 1);
  assert.equal(app.events.reloads, 1);
});

test('falha ao sair mantém a sessão visível em vez de fingir que encerrou', async () => {
  const app = loadApp({ '/api/auth/logout': { status: 500, body: {} } });
  app.run(`state.user = { id: 'x' }`);
  await app.run('doLogout()');
  assert.equal(app.events.reloads, 0);
  assert.notEqual(app.run('state.user'), null);
});
