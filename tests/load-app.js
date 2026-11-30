// Carrega public/app.js com um DOM mínimo para testar o HTML gerado e as chamadas feitas pelas telas.
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = readFileSync(path.resolve(__dirname, '../public/app.js'), 'utf8');

function loadApp(responses = {}) {
  const elements = {};
  const events = { reloads: 0, resets: 0, requests: [], confirms: [], confirmAnswer: true };
  const element = () => ({
    innerHTML: '', textContent: '', value: '', dataset: {},
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute() {}, appendChild() {}, remove() {},
    querySelector: () => null, querySelectorAll: () => [],
    reset() { events.resets += 1; }
  });
  const context = vm.createContext({
    document: {
      addEventListener() {},
      querySelector: selector => (elements[selector] ||= element()),
      querySelectorAll: () => [],
      createElement: element,
      documentElement: element()
    },
    window: { confirm: message => { events.confirms.push(message); return events.confirmAnswer; } },
    location: { reload() { events.reloads += 1; } },
    sessionStorage: { setItem() {}, getItem: () => null, removeItem() {} },
    setTimeout() {},
    Intl,
    fetch: async (url, options = {}) => {
      events.requests.push({ url, method: options.method || 'GET', body: options.body && JSON.parse(options.body) });
      const { status = 200, body = [] } = responses[url] || {};
      return { status, ok: status < 400, json: async () => body };
    }
  });
  vm.runInContext(source, context);
  return { run: code => vm.runInContext(code, context), elements, events };
}

module.exports = { loadApp };
