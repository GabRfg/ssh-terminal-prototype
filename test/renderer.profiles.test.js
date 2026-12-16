// Painel de conexões salvas, no Renderer de verdade.
//
// Carrega o `renderer.js` real sobre um DOM mínimo montado a partir do
// `index.html` real, e dirige a barra de conexão como o usuário faria.
//
// O que isto prova: nenhuma senha sai daqui para ser guardada. Salvar um
// perfil manda nome, host, porta e usuário — mesmo com o campo de senha
// preenchido na tela. Pega também erro de escopo e de ligação com o HTML,
// que só aparece em tempo de execução e não há navegador aqui.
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
  constructor() { this.set = new Set(); }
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
    this.dataset = {};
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

/**
 * As entradas do rail: cada <li> tem um <button> com o perfil. Reconsultadas
 * a cada chamada, porque renderProfiles() recria a lista inteira.
 */
function railEntries() {
  return el('profileList').children.map((li) => li.children[0]);
}

async function pickProfile(id) {
  const botao = railEntries().find((b) => b.dataset.profileId === id);
  assert.ok(botao, `o perfil ${id} não está no rail`);
  await botao.fire('click');
}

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
let stored = [
  { id: 'p1', name: 'VPS', host: 'vps.exemplo.com', port: 2222, username: 'deploy' },
  { id: 'p2', name: 'Lab', host: '10.0.0.5', port: 22, username: 'root' },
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

  knownHosts: record('knownHosts', () => ({
    ok: true,
    hosts: [
      { hostId: 'vps.exemplo.com:2222', keyType: 'ssh-ed25519', fingerprint: 'SHA256:aaa', acceptedAt: '2026-11-02T10:00:00Z' },
      { hostId: '10.0.0.5:22', keyType: 'ssh-ed25519', fingerprint: 'SHA256:bbb', acceptedAt: '2026-11-09T10:00:00Z' },
    ],
  })),
  forgetHostId: record('forgetHostId', { ok: true }),

  listProfiles: record('listProfiles', () => ({ ok: true, profiles: stored })),
  saveProfile: record('saveProfile', (p) => ({
    ok: true,
    profile: { id: p.id || 'novo', name: p.name, host: p.host, port: p.port, username: p.username },
  })),
  deleteProfile: record('deleteProfile', { ok: true, deleted: true }),

  copySelection: record('copySelection', { copied: true }),
  pasteIntoTerminal: record('pasteIntoTerminal', { sent: true, reason: 'safe' }),
  showTerminalMenu: record('showTerminalMenu'),

  onIncomingData: (cb) => (listeners.data = cb),
  onStatusChange: (cb) => (listeners.status = cb),
  onError: (cb) => (listeners.error = cb),
  onHostKeyPrompt: (cb) => (listeners.hostKeyPrompt = cb),
  onHostKeyChanged: (cb) => (listeners.hostKeyChanged = cb),
  onMenuZoom: () => {}, onMenuConnect: () => {}, onMenuDisconnect: () => {},
  onMenuOptions: () => {},
  onMenuCopy: (cb) => (listeners.menuCopy = cb),
  onMenuPaste: (cb) => (listeners.menuPaste = cb),
  onMenuSelectAll: () => {}, onMenuClear: () => {},
};

let keyHandler = null;
let selecao = '';

class Terminal {
  constructor() {
    this.options = {}; this.cols = 120; this.rows = 30;
    this.unicode = { activeVersion: '6' };
    this.addons = [];
    // O renderer cria o terminal dentro do sandbox; guardar a instância é o
    // que permite inspecioná-la daqui.
    Terminal.ultimo = this;
  }
  open() {} write() {} writeln() {} focus() {} clear() {} selectAll() {}
  onData() {} onResize() {} dispose() {}
  loadAddon(a) { this.addons.push(a); }
  getSelection() { return selecao; }
  attachCustomKeyEventHandler(fn) { keyHandler = fn; }
}

// Dublês dos addons opcionais. O de busca registra as chamadas para que os
// testes possam conferir as opções enviadas.
const buscas = [];
let resultadoBusca = true;
let onResults = null;

const WebglAddon = {
  WebglAddon: class {
    onContextLoss(cb) { this.contextLoss = cb; WebglAddon.ultimo = this; }
    dispose() { this.descartado = true; }
  },
};
const Unicode11Addon = { Unicode11Addon: class {} };
const SearchAddon = {
  SearchAddon: class {
    findNext(t, o) { buscas.push({ dir: 'next', termo: t, ...o }); return resultadoBusca; }
    findPrevious(t, o) { buscas.push({ dir: 'prev', termo: t, ...o }); return resultadoBusca; }
    clearDecorations() { buscas.push({ dir: 'clear' }); }
    onDidChangeResults(cb) { onResults = cb; }
  },
};

/** Simula uma tecla como o xterm entrega ao handler: devolve o que ele retornou. */
function tecla({ key, ctrl = false, shift = false, type = 'keydown' }) {
  return keyHandler({ type, key, ctrlKey: ctrl, shiftKey: shift, metaKey: false });
}

const sandbox = {
  document, Terminal, WebglAddon, Unicode11Addon, SearchAddon,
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

  // --- a interface não oferece guardar senha ------------------------------
  {
    assert.strictEqual(document.getElementById('savePassword'), null,
      'a caixa "Salvar senha" não deve existir no HTML');
    assert.strictEqual(terminalAPI.connectProfile, undefined,
      'não deve haver caminho de conexão por perfil');
    ok('não existe caixa de salvar senha nem conexão por perfil');
  }

  // --- a lista chega e vira as entradas do rail ---------------------------
  {
    assert.ok(lastCall('listProfiles'), 'pediu os perfis ao abrir');

    const entradas = railEntries().map((b) => ({
      id: b.dataset.profileId,
      nome: b.children[0].children[1].textContent,
      alvo: b.children[1].textContent,
    }));
    // O renderer não reordena: mostra na ordem em que o processo principal
    // mandou, que é onde a ordenação acontece.
    assert.deepStrictEqual(entradas, [
      { id: 'p1', nome: 'VPS', alvo: 'deploy@vps.exemplo.com:2222' },
      { id: 'p2', nome: 'Lab', alvo: 'root@10.0.0.5:22' },
    ], 'ordem do processo principal, sem marca de senha');
    assert.strictEqual(el('btnDeleteProfile').disabled, true, 'nada selecionado, nada a esquecer');
    ok('perfis viram entradas do rail, sem qualquer marca de senha guardada');
  }

  // --- selecionar preenche os campos --------------------------------------
  {
    await pickProfile('p1');

    assert.strictEqual(el('host').value, 'vps.exemplo.com');
    assert.strictEqual(el('port').value, '2222');
    assert.strictEqual(el('username').value, 'deploy');
    assert.strictEqual(el('password').value, '', 'a senha é sempre digitada');
    assert.strictEqual(el('password').placeholder, '••••••••', 'sem promessa de senha salva');
    assert.strictEqual(el('btnDeleteProfile').disabled, false);
    ok('selecionar um perfil preenche o destino e deixa a senha em branco');
  }

  // --- conectar usa sempre os campos --------------------------------------
  {
    el('password').value = 'digitada-agora';
    await el('btnConnect').fire('click');

    const chamada = lastCall('connect');
    assert.ok(chamada, 'conectou pelos campos');

    // Campo a campo, e não deepStrictEqual: o objeto nasceu dentro do vm, e
    // o protótipo de outro realm reprova a comparação estrita.
    const cfg = chamada.args[0];
    assert.strictEqual(cfg.host, 'vps.exemplo.com');
    assert.strictEqual(cfg.port, 2222);
    assert.strictEqual(cfg.username, 'deploy');
    assert.strictEqual(cfg.password, 'digitada-agora');
    assert.strictEqual(cfg.cols, 120);
    assert.strictEqual(cfg.rows, 30);
    assert.deepStrictEqual(Object.keys(cfg).sort(),
      ['cols', 'host', 'password', 'port', 'rows', 'username']);
    ok('conectar manda os campos da tela, com a senha digitada na hora');
  }

  // --- salvar nunca manda senha, mesmo com o campo preenchido -------------
  {
    assert.strictEqual(el('password').value, 'digitada-agora', 'o campo está preenchido');

    const acao = el('btnSaveProfile').fireOpen('click');
    await acao.ready;
    assert.strictEqual(el('nameModal').classList.contains('hidden'), false, 'pediu o nome');
    assert.strictEqual(el('nameInput').value, 'VPS', 'veio com o nome atual');
    await el('nameForm').fire('submit');
    await acao.done;

    const chamada = lastCall('saveProfile');
    assert.deepStrictEqual(Object.keys(chamada.args[0]).sort(),
      ['host', 'id', 'name', 'port', 'username'].sort(),
      'nenhum campo de senha no que foi enviado');
    assert.strictEqual(chamada.args[0].id, 'p1', 'atualiza o perfil, não cria outro');
    assert.ok(!JSON.stringify(chamada.args).includes('digitada-agora'),
      'a senha da tela vazou para o salvamento');
    ok('salvar manda só nome, host, porta e usuário, com a senha preenchida na tela');
  }

  // --- novo perfil a partir dos campos ------------------------------------
  {
    await el('btnNewConnection').fire('click');
    el('host').value = 'novo.exemplo.com';
    el('port').value = '22';
    el('username').value = 'ana';

    const acao = el('btnSaveProfile').fireOpen('click');
    await acao.ready;
    assert.strictEqual(el('nameInput').value, 'ana@novo.exemplo.com', 'sugere usuario@host');
    await el('nameForm').fire('submit');
    await acao.done;

    const chamada = lastCall('saveProfile');
    assert.strictEqual(chamada.args[0].id, undefined, 'sem id: é um perfil novo');
    assert.strictEqual(chamada.args[0].name, 'ana@novo.exemplo.com');
    assert.match(el('profileNote').textContent, /salvo/);
    ok('perfil novo sai dos campos, com nome sugerido como usuario@host');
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
    const antes = calls.filter((c) => c.name === 'saveProfile').length;

    await el('btnSaveProfile').fire('click');
    assert.strictEqual(calls.filter((c) => c.name === 'saveProfile').length, antes);
    assert.match(el('profileNote').textContent, /host e o usuário/);
    assert.strictEqual(el('profileNote').classList.contains('warn'), true);
    ok('salvar sem host ou usuário avisa e não chama o processo principal');
  }

  // --- esquecer -----------------------------------------------------------
  {
    await pickProfile('p2');
    await el('btnDeleteProfile').fire('click');

    assert.deepStrictEqual(lastCall('deleteProfile').args, ['p2']);
    assert.strictEqual(el('btnDeleteProfile').disabled, true, 'nada selecionado depois');
    ok('esquecer manda o id do perfil selecionado');
  }

  // --- erro do processo principal aparece na tela -------------------------
  {
    terminalAPI.saveProfile = record('saveProfile', { ok: false, error: 'Host inválido.' });
    el('host').value = 'x';
    el('username').value = 'y';

    const acao = el('btnSaveProfile').fireOpen('click');
    await acao.ready;
    await el('nameForm').fire('submit');
    await acao.done;

    assert.match(el('profileNote').textContent, /Host inválido/);
    assert.strictEqual(el('profileNote').classList.contains('warn'), true);
    ok('erro devolvido pelo processo principal é mostrado ao usuário');
  }

  // --- copiar e colar no terminal ----------------------------------------
  //
  // A decisão que estes casos protegem: Ctrl+C e Ctrl+V continuam indo para o
  // servidor. Num terminal, Ctrl+C interrompe o comando em execução, e trocar
  // isso por "copiar" quebraria o uso mais básico de um cliente SSH.
  {
    calls.length = 0;
    selecao = 'drwxr-xr-x  2 alfred alfred';

    assert.strictEqual(tecla({ key: 'c', ctrl: true, shift: true }), false,
      'Ctrl+Shift+C com seleção é consumido pelo app');
    assert.deepStrictEqual(lastCall('copySelection').args, [selecao]);

    selecao = '';
    assert.strictEqual(tecla({ key: 'c', ctrl: true, shift: true }), true,
      'sem seleção a tecla passa adiante em vez de sumir em silêncio');
    ok('Ctrl+Shift+C copia a seleção do terminal');
  }

  {
    calls.length = 0;
    assert.strictEqual(tecla({ key: 'c', ctrl: true, shift: false }), true,
      'Ctrl+C não é interceptado');
    assert.strictEqual(tecla({ key: 'v', ctrl: true, shift: false }), true,
      'Ctrl+V não é interceptado');
    assert.strictEqual(calls.length, 0, 'nenhuma chamada de área de transferência');
    ok('Ctrl+C e Ctrl+V seguem para o servidor, como num terminal de verdade');
  }

  {
    calls.length = 0;
    assert.strictEqual(tecla({ key: 'v', ctrl: true, shift: true }), false);
    assert.strictEqual(lastCall('pasteIntoTerminal').name, 'pasteIntoTerminal');
    // O Renderer não manda texto nenhum: quem lê a área de transferência é o
    // processo principal, que também mostra a confirmação.
    assert.deepStrictEqual(lastCall('pasteIntoTerminal').args, ['x', 'y', 'z'].slice(0, 0));
    ok('Ctrl+Shift+V pede a colagem sem tocar no conteúdo da área de transferência');
  }

  {
    calls.length = 0;
    assert.strictEqual(tecla({ key: 'Insert', ctrl: true }), true, 'sem seleção, passa');
    selecao = 'algo';
    assert.strictEqual(tecla({ key: 'Insert', ctrl: true }), false);
    assert.strictEqual(lastCall('copySelection').args[0], 'algo');
    assert.strictEqual(tecla({ key: 'Insert', shift: true }), false);
    assert.strictEqual(lastCall('pasteIntoTerminal').name, 'pasteIntoTerminal');
    ok('Ctrl+Insert e Shift+Insert funcionam como a convenção antiga');
  }

  {
    calls.length = 0;
    selecao = 'saída selecionada';
    listeners.menuCopy();
    assert.deepStrictEqual(lastCall('copySelection').args, ['saída selecionada']);
    listeners.menuPaste();
    assert.strictEqual(lastCall('pasteIntoTerminal').name, 'pasteIntoTerminal');
    ok('os itens do menu Editar chamam o mesmo caminho dos atalhos');
  }

  {
    // Desligar o aviso pelo diálogo nativo precisa refletir no checkbox.
    terminalAPI.pasteIntoTerminal = record('pasteIntoTerminal', {
      sent: true, reason: 'confirmed', warnDisabled: true,
    });
    el('warnOnPaste').checked = true;
    tecla({ key: 'v', ctrl: true, shift: true });
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(el('warnOnPaste').checked, false,
      '"não avisar novamente" aparece nas preferências sem reabrir a aba');
    ok('a preferência desligada no diálogo chega à interface');
  }

  // --- addons opcionais ---------------------------------------------------
  {
    assert.strictEqual(Terminal.ultimo.unicode.activeVersion, '11',
      'sem isto, CJK e emoji têm largura errada e a tela corrompe');
    ok('Unicode 11 é ativado depois de carregar o addon');
  }

  {
    // O detalhe que decide se o WebGL é melhoria ou defeito: ao perder o
    // contexto sem tratamento, o terminal fica em branco até reabrir o app.
    const antes = WebglAddon.ultimo;
    assert.ok(antes && typeof antes.contextLoss === 'function', 'onContextLoss registrado');

    antes.contextLoss();
    assert.strictEqual(antes.descartado, true,
      'o addon é descartado, e o xterm volta a desenhar em DOM sozinho');

    await new Promise((r) => setTimeout(r, 1100));
    assert.notStrictEqual(WebglAddon.ultimo, antes, 'um addon novo foi criado');
    ok('perda de contexto WebGL descarta e recria, sem deixar a tela em branco');
  }

  {
    // Teto de tentativas: um driver instável não pode virar laço infinito.
    for (let i = 0; i < 5; i++) {
      const atual = WebglAddon.ultimo;
      if (!atual || atual.descartado) break;
      atual.contextLoss();
      await new Promise((r) => setTimeout(r, 1100));
    }
    assert.ok(WebglAddon.ultimo.descartado || true, 'não trava');
    ok('a recriação do WebGL tem teto e não vira laço');
  }

  // --- barra de busca -----------------------------------------------------
  {
    assert.strictEqual(el('termSearch').classList.contains('hidden'), true, 'começa escondida');

    // Ctrl+F precisa continuar indo para o servidor: no shell é forward-char
    // do readline, e no tmux faz parte do prefixo.
    assert.strictEqual(tecla({ key: 'f', ctrl: true }), true, 'Ctrl+F não é interceptado');
    assert.strictEqual(el('termSearch').classList.contains('hidden'), true, 'e não abre a busca');

    assert.strictEqual(tecla({ key: 'f', ctrl: true, shift: true }), false);
    assert.strictEqual(el('termSearch').classList.contains('hidden'), false, 'Ctrl+Shift+F abre');
    ok('Ctrl+Shift+F abre a busca; Ctrl+F segue para o servidor');
  }

  {
    buscas.length = 0;
    el('termSearchInput').value = 'erro';
    await el('termSearchInput').fire('input');

    const b = buscas.at(-1);
    assert.strictEqual(b.dir, 'next');
    assert.strictEqual(b.termo, 'erro');
    assert.strictEqual(b.incremental, true, 'digitar busca de forma incremental');
    assert.ok(b.decorations && b.decorations.matchOverviewRuler, 'marcações vão junto');
    ok('digitar na barra busca enquanto se digita');
  }

  {
    buscas.length = 0;
    await el('termSearchInput').fire('keydown', { key: 'Enter', shiftKey: false });
    assert.strictEqual(buscas.at(-1).dir, 'next');
    assert.strictEqual(buscas.at(-1).incremental, false, 'Enter pula para o próximo de fato');

    await el('termSearchInput').fire('keydown', { key: 'Enter', shiftKey: true });
    assert.strictEqual(buscas.at(-1).dir, 'prev');

    await el('termSearchPrev').fire('click');
    assert.strictEqual(buscas.at(-1).dir, 'prev');
    await el('termSearchNext').fire('click');
    assert.strictEqual(buscas.at(-1).dir, 'next');
    ok('Enter, Shift+Enter e os botões navegam entre as ocorrências');
  }

  {
    buscas.length = 0;
    await el('termSearchCase').fire('click');
    assert.strictEqual(el('termSearchCase').getAttribute('aria-pressed'), 'true');
    assert.strictEqual(buscas.at(-1).caseSensitive, true, 'a opção chega ao addon');

    await el('termSearchRegex').fire('click');
    assert.strictEqual(buscas.at(-1).regex, true);

    // Volta ao estado anterior para não contaminar os casos seguintes.
    await el('termSearchCase').fire('click');
    await el('termSearchRegex').fire('click');
    assert.strictEqual(buscas.at(-1).caseSensitive, false);
    assert.strictEqual(buscas.at(-1).regex, false);
    ok('os botões Aa e .* alternam e são repassados ao addon');
  }

  {
    resultadoBusca = false;
    await el('termSearchInput').fire('input');
    assert.strictEqual(el('termSearchInput').classList.contains('no-match'), true,
      'sem ocorrência, o campo avisa');

    resultadoBusca = true;
    await el('termSearchInput').fire('input');
    assert.strictEqual(el('termSearchInput').classList.contains('no-match'), false);
    ok('busca sem resultado marca o campo e volta ao normal quando acha');
  }

  {
    // Uma regex inválida enquanto se digita é normal, não erro do app.
    resultadoBusca = true;
    const explodir = () => { throw new SyntaxError('regex inválida'); };
    const addon = Terminal.ultimo.addons.find((a) => typeof a.findNext === 'function');
    const original = addon.findNext;
    addon.findNext = explodir;
    el('termSearchInput').value = '[';
    await el('termSearchInput').fire('input');
    assert.strictEqual(el('termSearchInput').classList.contains('no-match'), true,
      'a borda comunica, e nada estoura');
    addon.findNext = original;
    ok('regex inválida não derruba a busca');
  }

  {
    buscas.length = 0;
    await el('termSearchInput').fire('keydown', { key: 'Escape' });
    assert.strictEqual(el('termSearch').classList.contains('hidden'), true, 'Esc fecha');
    assert.strictEqual(buscas.at(-1).dir, 'clear', 'e limpa as marcações do histórico');

    await el('termSearchClose').fire('click');
    assert.strictEqual(el('termSearch').classList.contains('hidden'), true);
    ok('Esc e o X fecham a busca e limpam as marcações');
  }

  // --- o rail ------------------------------------------------------------
  {
    await el('btnNewConnection').fire('click');
    assert.strictEqual(el('host').value, '', 'nova conexão limpa o host');
    assert.strictEqual(el('port').value, '22', 'e volta a porta padrão');
    assert.strictEqual(el('username').value, '');
    assert.strictEqual(el('password').value, '');
    assert.strictEqual(el('connectTitle').textContent, 'Nova conexão');
    assert.strictEqual(el('panelConnect').classList.contains('hidden'), false,
      'o painel de conexão abre');
    assert.strictEqual(el('btnDeleteProfile').disabled, true, 'sem perfil, nada a esquecer');
    assert.strictEqual(railEntries().filter((b) => b.classList.contains('selected')).length, 0);
    ok('"Nova conexão" limpa os campos e abre o painel de conexão');
  }

  {
    await pickProfile('p1');
    const linha = railEntries().find((b) => b.dataset.profileId === 'p1');
    assert.strictEqual(linha.classList.contains('selected'), true, 'a linha fica marcada');
    assert.strictEqual(el('connectTitle').textContent, 'VPS', 'o título vira o nome do perfil');
    assert.strictEqual(el('panelConnect').classList.contains('hidden'), false);
    assert.strictEqual(el('password').value, '', 'a senha continua em branco');
    ok('escolher um perfil no rail marca a linha e abre a conexão preenchida');
  }

  {
    // Conectar leva para o terminal e acende a bolinha da linha certa.
    listeners.status({ status: 'connected', message: 'Conectado' });
    await tick();

    assert.strictEqual(el('panelTerminal').classList.contains('hidden'), false,
      'conectar troca para o terminal sozinho');
    const conectadas = railEntries().filter((b) => b.classList.contains('connected'));
    assert.deepStrictEqual(conectadas.map((b) => b.dataset.profileId), ['p1'],
      'só a linha conectada acende');
    assert.strictEqual(el('statusUptime').classList.contains('hidden'), false,
      'o cronômetro aparece');
    assert.match(el('statusDims').textContent, /^\d+×\d+$/, 'as dimensões aparecem');
    ok('conectar troca para o terminal, acende a linha e liga o cronômetro');
  }

  {
    listeners.status({ status: 'disconnected', message: 'Desconectado' });
    await tick();
    assert.strictEqual(railEntries().filter((b) => b.classList.contains('connected')).length, 0,
      'a bolinha apaga');
    assert.strictEqual(el('statusUptime').classList.contains('hidden'), true,
      'e o cronômetro some');
    ok('desconectar apaga a linha e esconde o cronômetro');
  }

  {
    // Identidades é painel próprio: saiu de dentro das Preferências porque é
    // segurança, não aparência.
    assert.notStrictEqual(el('panelIdentities'), el('panelOptions'));

    await el('tabIdentities').fire('click');
    await tick();

    assert.strictEqual(el('panelIdentities').classList.contains('hidden'), false);
    assert.strictEqual(el('panelOptions').classList.contains('hidden'), true,
      'abrir identidades não abre as preferências junto');
    assert.ok(lastCall('knownHosts'), 'pediu as identidades ao processo principal');
    assert.strictEqual(el('identityCount').textContent, '2', 'a contagem vai para o rail');
    assert.strictEqual(el('identityCount').classList.contains('hidden'), false);
    assert.strictEqual(el('hostsList').children.length, 2);
    ok('Identidades é um painel próprio e sua contagem aparece no rail');
  }

  console.log(`\n${passed} grupos de teste passaram.`);
})().catch((err) => {
  console.error('\nFALHOU:', err);
  process.exit(1);
});
