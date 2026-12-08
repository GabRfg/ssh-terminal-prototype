// Painel de conexões salvas, no Renderer de verdade.
//
// Carrega o `renderer.js` real sobre um DOM mínimo montado a partir do
// `index.html` real, e dirige a barra de conexão como o usuário faria.
//
// O que isto prova, e nenhum teste de processo principal provaria: que a
// senha guardada NÃO passa pelo Renderer. Conectar com um perfil que tem
// senha manda só o id; o host, o usuário e a senha saem do store, do outro
// lado da ponte IPC. Pega também erro de escopo e de ligação com o HTML, que
// só aparece em tempo de execução e não há navegador aqui.
//
// O aviso "Falha ao carregar preferências" na saída é esperado: o DOM mínimo
// não modela o painel de preferências, e o renderer trata isso sozinho. Nada
// a ver com os perfis.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const RENDERER = path.join(__dirname, '..', 'src', 'renderer', 'renderer.js');
const INDEX = path.join(__dirname, '..', 'src', 'renderer', 'index.html');

let passed = 0;
function ok(name) {
  passed++;
  console.log(`  ok  ${name}`);
}

/* ------------------------------------------------------------------ DOM */

class ClassList {
  constructor() {
    this.set = new Set();
  }
  add(...n) { n.forEach((x) => this.set.add(x)); }
  remove(...n) { n.forEach((x) => this.set.delete(x)); }
  contains(n) { return this.set.has(n); }
  toggle(n, force) {
    const want = force === undefined ? !this.set.has(n) : Boolean(force);
    if (want) this.set.add(n); else this.set.delete(n);
    return want;
  }
}

class Element {
  constructor(tag, id = '') {
    this.tagName = String(tag).toUpperCase();
    this.id = id;
    this.children = [];
    this.listeners = new Map();
    this.classList = new ClassList();
    this.style = {};
    this.textContent = '';
    this.value = '';
    this.placeholder = '';
    this.disabled = false;
    this.checked = false;
    this.type = '';
  }

  set className(v) { this.classList.set = new Set(String(v).split(/\s+/).filter(Boolean)); }
  get className() { return [...this.classList.set].join(' '); }

  setAttribute(n, v) { this[n] = v; }
  getAttribute(n) { return this[n]; }
  appendChild(c) { this.children.push(c); return c; }
  append(...n) { n.forEach((x) => this.appendChild(x)); }
  replaceChildren(...n) { this.children = []; n.forEach((x) => this.appendChild(x)); }
  addEventListener(e, h) {
    if (!this.listeners.has(e)) this.listeners.set(e, []);
    this.listeners.get(e).push(h);
  }
  removeEventListener(e, h) {
    const l = this.listeners.get(e) || [];
    const i = l.indexOf(h);
    if (i >= 0) l.splice(i, 1);
  }
  focus() {}
  select() {}
  querySelector() { return null; }
  querySelectorAll() { return []; }

  /** Dispara e espera os handlers assíncronos terminarem. */
  async fire(event, payload = {}) {
    const list = [...(this.listeners.get(event) || [])];
    assert.ok(list.length > 0, `nenhum handler de "${event}" em #${this.id || this.tagName}`);
    for (const h of list) {
      await h({ preventDefault() {}, stopPropagation() {}, target: this, ...payload });
    }
    await tick();
  }

  /**
   * Dispara sem esperar o fim, para ação que abre diálogo e só conclui
   * quando ele é respondido. Devolve `{ ready, done }` em vez da promessa:
   * um `return` de promessa dentro de função async seria adotado por ela, e
   * esperar o disparo passaria a esperar o diálogo — impasse, já que é o
   * próprio teste que precisa respondê-lo.
   */
  fireOpen(event, payload = {}) {
    const list = [...(this.listeners.get(event) || [])];
    assert.ok(list.length > 0, `nenhum handler de "${event}" em #${this.id || this.tagName}`);
    const done = Promise.all(
      list.map((h) => h({ preventDefault() {}, stopPropagation() {}, target: this, ...payload }))
    );
    return { ready: tick(), done };
  }
}

const tick = () => new Promise((r) => setImmediate(r));

/** Nós a partir do index.html real: tag, classes e atributos iniciais. */
function nodesFromHtml() {
  const html = fs.readFileSync(INDEX, 'utf8');
  const map = new Map();
  for (const m of html.matchAll(/<([a-zA-Z][\w-]*)\s([^>]*?)id="([^"]+)"([^>]*)>/g)) {
    const [, tag, before, id, after] = m;
    const attrs = `${before} ${after}`;
    const node = new Element(tag, id);
    const cls = /class="([^"]*)"/.exec(attrs);
    if (cls) node.className = cls[1];
    const type = /type="([^"]*)"/.exec(attrs);
    if (type) node.type = type[1];
    const value = /value="([^"]*)"/.exec(attrs);
    if (value) node.value = value[1];
    const ph = /placeholder="([^"]*)"/.exec(attrs);
    if (ph) node.placeholder = ph[1];
    if (/\sdisabled(?:[\s=>]|$)/.test(attrs)) node.disabled = true;
    map.set(id, node);
  }
  return map;
}

const nodes = nodesFromHtml();

const document = {
  listeners: new Map(),
  getElementById(id) { return nodes.get(id) || null; },
  createElement(tag) { return new Element(tag); },
  addEventListener(e, h) {
    if (!this.listeners.has(e)) this.listeners.set(e, []);
    this.listeners.get(e).push(h);
  },
  removeEventListener(e, h) {
    const l = this.listeners.get(e) || [];
    const i = l.indexOf(h);
    if (i >= 0) l.splice(i, 1);
  },
  body: new Element('body'),
};

/* ------------------------------------------------------- terminalAPI falsa */

const calls = [];
const listeners = {};
let encryption = { available: true, reason: null };
let stored = [
  { id: 'p1', name: 'VPS', host: 'vps.exemplo.com', port: 2222, username: 'deploy', hasPassword: true, lastUsedAt: null },
  { id: 'p2', name: 'Lab', host: '10.0.0.5', port: 22, username: 'root', hasPassword: false, lastUsedAt: null },
];

function record(name, result) {
  return async (...args) => {
    calls.push({ name, args });
    return typeof result === 'function' ? result(...args) : result;
  };
}

const { sanitize, toXtermOptions, THEME_PRESETS } = require(
  path.join(__dirname, '..', 'src', 'main', 'settings-store')
);
const REAL_SETTINGS = sanitize({});

const terminalAPI = {
  connect: record('connect'),
  connectProfile: record('connectProfile'),
  sendData: record('sendData'),
  resize: record('resize'),
  disconnect: record('disconnect'),
  respondHostKey: record('respondHostKey'),
  forgetHost: record('forgetHost', true),
  openLink: record('openLink', true),

  getSettings: record('getSettings', {
    settings: REAL_SETTINGS, xterm: toXtermOptions(REAL_SETTINGS), presets: THEME_PRESETS,
  }),
  saveSettings: record('saveSettings', (s) => ({ settings: sanitize(s), xterm: toXtermOptions(s) })),
  resetSettings: record('resetSettings', {
    settings: REAL_SETTINGS, xterm: toXtermOptions(REAL_SETTINGS),
  }),

  listProfiles: record('listProfiles', () => ({ ok: true, profiles: stored, encryption })),
  saveProfile: record('saveProfile', (p) => ({
    ok: true,
    profile: {
      id: p.id || 'novo', name: p.name, host: p.host, port: p.port, username: p.username,
      hasPassword: Boolean(p.savePassword), lastUsedAt: null,
    },
  })),
  deleteProfile: record('deleteProfile', { ok: true, deleted: true }),

  onIncomingData: (cb) => (listeners.data = cb),
  onStatusChange: (cb) => (listeners.status = cb),
  onError: (cb) => (listeners.error = cb),
  onHostKeyPrompt: (cb) => (listeners.hostKeyPrompt = cb),
  onHostKeyChanged: (cb) => (listeners.hostKeyChanged = cb),
};

class Terminal {
  constructor() { this.options = {}; this.cols = 120; this.rows = 30; }
  open() {} write() {} writeln() {} focus() {} clear() {}
  onData() {} onResize() {} loadAddon() {} dispose() {}
}

const sandbox = {
  document, Terminal,
  FitAddon: { FitAddon: class { activate() {} fit() {} dispose() {} } },
  console, setTimeout, clearTimeout, setInterval, clearInterval, setImmediate,
  Math, Date, Number, String, Boolean, Object, Array, JSON, Map, Set, Promise,
  Error, RegExp, isNaN, parseInt, parseFloat,
  alert: () => {},
};
sandbox.window = {
  terminalAPI,
  addEventListener() {}, removeEventListener() {},
  requestAnimationFrame: (fn) => setImmediate(fn),
  devicePixelRatio: 1,
};
sandbox.globalThis = sandbox;

const el = (id) => {
  const n = document.getElementById(id);
  assert.ok(n, `#${id} não existe no index.html`);
  return n;
};
const lastCall = (name) => [...calls].reverse().find((c) => c.name === name);

(async () => {
  vm.runInNewContext(fs.readFileSync(RENDERER, 'utf8'), sandbox, { filename: 'renderer.js' });
  const ready = document.listeners.get('DOMContentLoaded');
  assert.ok(ready && ready.length === 1, 'renderer registrou DOMContentLoaded');

  await ready[0]({});
  await tick();
  await tick();
  ok('renderer.js carrega sobre o DOM e o index.html sem erro de escopo');

  // --- a lista chega e vira opções ----------------------------------------
  {
    assert.ok(lastCall('listProfiles'), 'pediu os perfis ao abrir');

    const opcoes = el('profileSelect').children.map((o) => ({ value: o.value, text: o.textContent }));
    assert.strictEqual(opcoes.length, 3, 'a opção vazia mais os dois perfis');
    assert.strictEqual(opcoes[0].value, '');
    assert.match(opcoes[1].text, /^VPS/);
    assert.ok(opcoes[1].text.includes('🔑'), 'perfil com senha é marcado');
    assert.strictEqual(opcoes[2].text, 'Lab', 'perfil sem senha não é marcado');

    assert.strictEqual(el('btnDeleteProfile').disabled, true, 'nada selecionado, nada a esquecer');
    assert.strictEqual(el('savePassword').disabled, false, 'com cifra, dá para marcar');
    assert.strictEqual(el('profileNote').classList.contains('hidden'), true);
    ok('perfis viram opções, com marca em quem tem senha guardada');
  }

  // --- selecionar preenche os campos --------------------------------------
  {
    el('profileSelect').value = 'p1';
    await el('profileSelect').fire('change');

    assert.strictEqual(el('host').value, 'vps.exemplo.com');
    assert.strictEqual(el('port').value, '2222');
    assert.strictEqual(el('username').value, 'deploy');
    assert.strictEqual(el('password').value, '', 'o campo de senha fica vazio');
    assert.strictEqual(el('password').placeholder, 'senha salva', 'mas sinaliza que existe uma');
    assert.strictEqual(el('savePassword').checked, true);
    assert.strictEqual(el('btnDeleteProfile').disabled, false);
    ok('selecionar um perfil preenche o destino e sinaliza a senha guardada');
  }

  // --- conectar com senha guardada manda só o id --------------------------
  //
  // O ponto central do desenho: nem a senha nem o destino saem daqui.
  {
    const antes = calls.length;
    await el('btnConnect').fire('click');

    const chamada = lastCall('connectProfile');
    assert.ok(chamada, 'usou connectProfile');
    assert.deepStrictEqual(chamada.args, ['p1', 120, 30], 'id do perfil e dimensões, nada mais');

    const conectouDireto = calls.slice(antes).find((c) => c.name === 'connect');
    assert.ok(!conectouDireto, 'não deveria usar o connect com campos');

    // Nenhuma chamada desde o clique carrega algo que pareça senha.
    for (const c of calls.slice(antes)) {
      assert.ok(!JSON.stringify(c.args).includes('senha'), `${c.name} levou texto de senha`);
    }
    ok('conectar com perfil manda só o id: senha e destino não saem do Renderer');
  }

  // --- editar um campo desfaz o vínculo -----------------------------------
  {
    el('host').value = 'outro.exemplo.com';
    await el('host').fire('input');
    assert.strictEqual(el('password').placeholder, '••••••••', 'a dica de senha salva some');

    await el('btnConnect').fire('click');
    const chamada = lastCall('connect');
    assert.ok(chamada, 'voltou a conectar pelos campos');
    assert.strictEqual(chamada.args[0].host, 'outro.exemplo.com');
    assert.strictEqual(chamada.args[0].password, '', 'sem senha digitada');
    ok('mexer no destino desfaz o vínculo e a conexão volta a usar os campos');
  }

  // --- digitar senha também desfaz o vínculo ------------------------------
  {
    el('profileSelect').value = 'p1';
    await el('profileSelect').fire('change');
    assert.strictEqual(el('password').placeholder, 'senha salva');

    el('password').value = 'digitada-agora';
    await el('password').fire('input');

    await el('btnConnect').fire('click');
    const chamada = lastCall('connect');
    assert.strictEqual(chamada.args[0].password, 'digitada-agora');
    ok('digitar uma senha nova tem precedência sobre a guardada');
  }

  // --- salvar com o campo vazio preserva a senha guardada -----------------
  {
    el('profileSelect').value = 'p1';
    await el('profileSelect').fire('change');
    assert.strictEqual(el('password').value, '');

    const acao = el('btnSaveProfile').fireOpen('click');
    await acao.ready;
    assert.strictEqual(el('nameModal').classList.contains('hidden'), false, 'pediu o nome');
    assert.strictEqual(el('nameInput').value, 'VPS', 'veio preenchido com o nome atual');
    await el('nameForm').fire('submit');
    await acao.done;

    const chamada = lastCall('saveProfile');
    assert.strictEqual(chamada.args[0].id, 'p1', 'atualiza o perfil, não cria outro');
    assert.strictEqual(chamada.args[0].savePassword, true);
    assert.strictEqual(chamada.args[0].password, undefined,
      'campo vazio não manda senha: o processo principal mantém a guardada');
    ok('salvar sem digitar senha não manda senha nenhuma pela ponte');
  }

  // --- salvar com senha digitada manda a senha ----------------------------
  {
    el('password').value = 'nova-senha';
    await el('password').fire('input');

    const acao = el('btnSaveProfile').fireOpen('click');
    await acao.ready;
    el('nameInput').value = 'VPS renomeado';
    await el('nameForm').fire('submit');
    await acao.done;

    const chamada = lastCall('saveProfile');
    assert.strictEqual(chamada.args[0].name, 'VPS renomeado');
    assert.strictEqual(chamada.args[0].password, 'nova-senha');
    ok('salvar com senha digitada manda a senha para ser cifrada');
  }

  // --- cancelar o diálogo de nome não salva -------------------------------
  {
    const antes = calls.filter((c) => c.name === 'saveProfile').length;
    const acao = el('btnSaveProfile').fireOpen('click');
    await acao.ready;
    await el('btnNameCancel').fire('click');
    await acao.done;
    assert.strictEqual(calls.filter((c) => c.name === 'saveProfile').length, antes);
    ok('cancelar o nome não salva nada');
  }

  // --- sem host ou usuário, nem chega a perguntar o nome ------------------
  {
    el('host').value = '';
    await el('host').fire('input');
    const antes = calls.filter((c) => c.name === 'saveProfile').length;

    await el('btnSaveProfile').fire('click');
    assert.strictEqual(calls.filter((c) => c.name === 'saveProfile').length, antes);
    assert.match(el('profileNote').textContent, /host e o usuário/);
    assert.strictEqual(el('profileNote').classList.contains('warn'), true);
    ok('salvar sem host ou usuário avisa e não chama o processo principal');
  }

  // --- esquecer -----------------------------------------------------------
  {
    el('profileSelect').value = 'p2';
    await el('profileSelect').fire('change');
    await el('btnDeleteProfile').fire('click');

    assert.deepStrictEqual(lastCall('deleteProfile').args, ['p2']);
    ok('esquecer manda o id do perfil selecionado');
  }

  // --- sem cifra do sistema -----------------------------------------------
  {
    encryption = { available: false, reason: 'nenhum chaveiro nesta sessão.' };
    stored = [{ ...stored[0], hasPassword: false }];

    el('profileSelect').value = 'p1';
    await el('profileSelect').fire('change');
    await el('btnDeleteProfile').fire('click');
    await tick();

    assert.strictEqual(el('savePassword').disabled, true, 'não dá para marcar');
    assert.strictEqual(el('savePassword').checked, false);
    assert.strictEqual(el('savePasswordRow').classList.contains('disabled'), true);
    assert.match(el('profileNote').textContent, /Não é possível salvar senhas/);
    assert.match(el('profileNote').textContent, /nenhum chaveiro nesta sessão/);
    assert.strictEqual(el('profileNote').classList.contains('warn'), true);
    ok('sem cifra do sistema, guardar senha fica indisponível e o motivo aparece');
  }

  console.log(`\n${passed} grupos de teste passaram.`);
})().catch((err) => {
  console.error('\nFALHOU:', err);
  process.exit(1);
});
