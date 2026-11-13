// Teste de fumaça do painel de arquivos no Renderer.
//
// Carrega o renderer.js de verdade sobre um DOM mínimo e uma terminalAPI
// falsa, e então dirige a interface como o usuário faria: conecta, navega,
// cria pasta, baixa e acompanha o progresso.
//
// O que isto pega, e que nenhum outro teste pegava: erro de escopo ou de
// ligação no Renderer — um elemento que o HTML não tem, um método que o
// preload não expõe, uma função declarada dentro da função errada. Esse tipo
// de falha só aparece em tempo de execução, e não há navegador aqui.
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

/* --------------------------------------------------------------------------
   DOM mínimo
   --------------------------------------------------------------------------
   Só o que o renderer usa: getElementById, createElement, classList,
   addEventListener/click/submit, append e as propriedades de texto e valor.
   Os ids vêm do index.html de verdade, então um elemento que o HTML não
   tem faz o teste falhar — que é justamente o ponto.
*/

class ClassList {
  constructor(node) {
    this.node = node;
    this.set = new Set();
  }
  add(...names) {
    names.forEach((n) => this.set.add(n));
  }
  remove(...names) {
    names.forEach((n) => this.set.delete(n));
  }
  contains(name) {
    return this.set.has(name);
  }
  toggle(name, force) {
    const want = force === undefined ? !this.set.has(name) : Boolean(force);
    if (want) {
      this.set.add(name);
    } else {
      this.set.delete(name);
    }
    return want;
  }
}

class Element {
  constructor(tag, id = '') {
    this.tagName = String(tag).toUpperCase();
    this.id = id;
    this.children = [];
    this.listeners = new Map();
    this.classList = new ClassList(this);
    this.style = {};
    this.dataset = {};
    this.textContent = '';
    this.value = '';
    this.disabled = false;
    this.type = '';
    this.checked = false;
  }

  set className(value) {
    this.classList.set = new Set(String(value).split(/\s+/).filter(Boolean));
  }
  get className() {
    return [...this.classList.set].join(' ');
  }

  setAttribute(name, value) {
    this[name] = value;
  }
  getAttribute(name) {
    return this[name];
  }
  appendChild(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  append(...nodes) {
    nodes.forEach((n) => this.appendChild(n));
  }
  replaceChildren(...nodes) {
    this.children = [];
    nodes.forEach((n) => this.appendChild(n));
  }
  addEventListener(event, handler) {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, []);
    }
    this.listeners.get(event).push(handler);
  }
  removeEventListener(event, handler) {
    const list = this.listeners.get(event) || [];
    const idx = list.indexOf(handler);
    if (idx >= 0) {
      list.splice(idx, 1);
    }
  }
  focus() {}
  select() {}
  blur() {}

  /** Dispara um evento e espera os handlers assíncronos terminarem. */
  async fire(event, payload = {}) {
    const list = [...(this.listeners.get(event) || [])];
    assert.ok(list.length > 0, `nenhum handler de "${event}" em #${this.id || this.tagName}`);
    for (const handler of list) {
      await handler({ preventDefault() {}, stopPropagation() {}, target: this, ...payload });
    }
    await new Promise((r) => setImmediate(r));
  }

  /**
   * Dispara sem esperar que os handlers terminem, para uma ação que abre um
   * diálogo e só conclui quando ele é respondido.
   *
   * Devolve `{ ready, done }` em vez da promessa dos handlers: um `return` de
   * promessa dentro de uma função async seria ADOTADO por ela, e esperar o
   * disparo passaria a esperar o diálogo — um impasse, já que é o próprio
   * teste que precisa respondê-lo.
   */
  fireOpen(event, payload = {}) {
    const list = [...(this.listeners.get(event) || [])];
    assert.ok(list.length > 0, `nenhum handler de "${event}" em #${this.id || this.tagName}`);
    const done = Promise.all(
      list.map((handler) =>
        handler({ preventDefault() {}, stopPropagation() {}, target: this, ...payload })
      )
    );
    // Um tick para que os handlers cheguem ao primeiro await (abrir o diálogo).
    return { ready: new Promise((r) => setImmediate(r)), done };
  }

  /** Busca em profundidade pela primeira ocorrência de uma classe. */
  find(className) {
    for (const child of this.children) {
      if (child.classList.contains(className)) {
        return child;
      }
      const deep = child.find && child.find(className);
      if (deep) {
        return deep;
      }
    }
    return null;
  }

  /** Todos os descendentes com uma classe. */
  findAll(className) {
    const out = [];
    for (const child of this.children) {
      if (child.classList.contains(className)) {
        out.push(child);
      }
      if (child.findAll) {
        out.push(...child.findAll(className));
      }
    }
    return out;
  }

  querySelector(selector) {
    if (selector.startsWith('#')) {
      return document.getElementById(selector.slice(1));
    }
    return this.querySelectorAll(selector)[0] || null;
  }

  /** Suporta só o que o renderer usa: '.classe', 'tag' e 'input[type="x"]'. */
  querySelectorAll(selector) {
    const byTag = /^([a-zA-Z]+)(?:\[type="([^"]+)"\])?$/.exec(selector);
    const match = (node) => {
      if (selector.startsWith('.')) {
        return node.classList.contains(selector.slice(1));
      }
      if (byTag) {
        return (
          node.tagName === byTag[1].toUpperCase() && (!byTag[2] || node.type === byTag[2])
        );
      }
      return false;
    };
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (match(child)) {
          out.push(child);
        }
        walk(child);
      }
    };
    walk(this);
    return out;
  }
}

/**
 * Monta os nós a partir do index.html de verdade: nome da tag, classes e
 * atributos iniciais. É isso que faz o teste valer — o estado inicial da
 * interface (o que começa com `hidden`, por exemplo) é o do arquivo real, não
 * um que o teste inventou.
 */
function nodesFromHtml() {
  const html = fs.readFileSync(INDEX, 'utf8');
  const map = new Map();

  for (const m of html.matchAll(/<([a-zA-Z][\w-]*)\s([^>]*?)id="([^"]+)"([^>]*)>/g)) {
    const [, tag, before, id, after] = m;
    const attrs = `${before} ${after}`;
    const node = new Element(tag, id);

    const cls = /class="([^"]*)"/.exec(attrs);
    if (cls) {
      node.className = cls[1];
    }
    const type = /type="([^"]*)"/.exec(attrs);
    if (type) {
      node.type = type[1];
    }
    const value = /value="([^"]*)"/.exec(attrs);
    if (value) {
      node.value = value[1];
    }
    if (/\sdisabled(?:[\s=>]|$)/.test(attrs)) {
      node.disabled = true;
    }
    map.set(id, node);
  }
  return map;
}

const nodes = nodesFromHtml();

const document = {
  listeners: new Map(),
  getElementById(id) {
    // Um id que o HTML não declara devolve null, como no navegador — e o
    // renderer vai estourar ao usá-lo, apontando a inconsistência.
    return nodes.get(id) || null;
  },
  createElement(tag) {
    return new Element(tag);
  },
  addEventListener(event, handler) {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, []);
    }
    this.listeners.get(event).push(handler);
  },
  removeEventListener(event, handler) {
    const list = this.listeners.get(event) || [];
    const idx = list.indexOf(handler);
    if (idx >= 0) {
      list.splice(idx, 1);
    }
  },
  body: new Element('body'),
};

/* --------------------------------------------------------------------------
   terminalAPI falsa: registra as chamadas e devolve o que o teste programar
   -------------------------------------------------------------------------- */

const calls = [];
const listeners = {};

function record(name, result) {
  return async (...args) => {
    calls.push({ name, args });
    return typeof result === 'function' ? result(...args) : result;
  };
}

const LISTING_ROOT = {
  path: '/home/deploy',
  parent: '/home',
  truncated: false,
  entries: [
    { name: 'projetos', type: 'dir', symlink: false, size: 0, mtimeMs: 1700000000000, mode: 0o755 },
    { name: 'notas.txt', type: 'file', symlink: false, size: 2048, mtimeMs: 1700000000000, mode: 0o644 },
  ],
};

const LISTING_SUB = {
  path: '/home/deploy/projetos',
  parent: '/home/deploy',
  truncated: false,
  entries: [{ name: 'app.log', type: 'file', symlink: false, size: 10, mtimeMs: 1700000000000, mode: 0o644 }],
};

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
  // O payload é o que o processo principal realmente manda: normalizado pelo
  // settings-store de verdade.
  getSettings: record('getSettings', {
    settings: REAL_SETTINGS,
    xterm: toXtermOptions(REAL_SETTINGS),
    presets: THEME_PRESETS,
  }),
  saveSettings: record('saveSettings', (s) => ({
    settings: sanitize(s),
    xterm: toXtermOptions(s),
  })),
  resetSettings: record('resetSettings', {
    settings: REAL_SETTINGS,
    xterm: toXtermOptions(REAL_SETTINGS),
  }),
  startTunnel: record('startTunnel', { ok: true }),
  stopTunnel: record('stopTunnel', true),
  listTunnels: record('listTunnels', []),
  openLink: record('openLink', true),

  sftpList: record('sftpList', (dir) => ({
    ok: true,
    listing: dir === '/home/deploy/projetos' ? LISTING_SUB : LISTING_ROOT,
  })),
  sftpMkdir: record('sftpMkdir', { ok: true, path: '/home/deploy/nova' }),
  sftpRename: record('sftpRename', { ok: true, path: '/home/deploy/renomeado' }),
  sftpDelete: record('sftpDelete', { ok: true, canceled: false, kind: 'file' }),
  sftpDownload: record('sftpDownload', { ok: true, canceled: false, transfer: { id: 1 } }),
  sftpUpload: record('sftpUpload', { ok: true, canceled: false, transfers: [], errors: [] }),
  sftpCancel: record('sftpCancel', true),

  onIncomingData: (cb) => (listeners.data = cb),
  onStatusChange: (cb) => (listeners.status = cb),
  onError: (cb) => (listeners.error = cb),
  onHostKeyPrompt: (cb) => (listeners.hostKeyPrompt = cb),
  onHostKeyChanged: (cb) => (listeners.hostKeyChanged = cb),
  onTunnelOpened: (cb) => (listeners.tunnelOpened = cb),
  onTunnelUpdate: (cb) => (listeners.tunnelUpdate = cb),
  onTunnelError: (cb) => (listeners.tunnelError = cb),
  onTunnelClosed: (cb) => (listeners.tunnelClosed = cb),
  onSftpTransfer: (cb) => (listeners.sftpTransfer = cb),
};

/** xterm.js falso: o painel de arquivos não depende do terminal. */
class Terminal {
  constructor() {
    this.options = {};
    this.cols = 80;
    this.rows = 24;
  }
  open() {}
  write() {}
  writeln() {}
  focus() {}
  clear() {}
  onData() {}
  onResize() {}
  loadAddon() {}
  dispose() {}
}

const sandbox = {
  document,
  Terminal,
  FitAddon: { FitAddon: class { activate() {} fit() {} dispose() {} } },
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  setImmediate,
  Math,
  Date,
  Number,
  String,
  Boolean,
  Object,
  Array,
  JSON,
  Map,
  Set,
  Promise,
  Error,
  RegExp,
  isNaN,
  parseInt,
  parseFloat,
};
sandbox.window = {
  terminalAPI,
  addEventListener() {},
  removeEventListener() {},
  requestAnimationFrame: (fn) => setImmediate(fn),
  devicePixelRatio: 1,
};
sandbox.globalThis = sandbox;

(async () => {
  // --- o renderer carrega e registra o DOMContentLoaded ---------------------
  vm.runInNewContext(fs.readFileSync(RENDERER, 'utf8'), sandbox, { filename: 'renderer.js' });
  const ready = document.listeners.get('DOMContentLoaded');
  assert.ok(ready && ready.length === 1, 'renderer registrou DOMContentLoaded');

  // Aqui estoura qualquer erro de escopo ou de ligação com o HTML.
  await ready[0]({});
  await new Promise((r) => setImmediate(r));
  ok('renderer.js carrega sobre o DOM e o index.html sem erro de escopo');

  const el = (id) => {
    const node = document.getElementById(id);
    assert.ok(node, `#${id} não existe no index.html`);
    return node;
  };

  // --- desconectado: painel bloqueado --------------------------------------
  {
    const msg = el('sftpMessage');
    assert.match(msg.textContent, /Conecte-se a um servidor/);
    assert.strictEqual(el('btnSftpUpload').disabled, true);
    assert.strictEqual(el('btnSftpMkdir').disabled, true);
    assert.strictEqual(el('btnSftpUp').disabled, true);
    assert.strictEqual(
      calls.filter((c) => c.name === 'sftpList').length,
      0,
      'nada é pedido ao servidor sem sessão'
    );
    ok('sem sessao o painel fica bloqueado e nao consulta o servidor');
  }

  // --- conecta e abre a aba ------------------------------------------------
  {
    listeners.status({ status: 'connected', message: 'Sessão de terminal ativa.' });
    await new Promise((r) => setImmediate(r));

    // Ainda em outra aba: nada é carregado até o usuário abrir "Arquivos".
    assert.strictEqual(calls.filter((c) => c.name === 'sftpList').length, 0);

    await el('tabFiles').fire('click');
    assert.strictEqual(el('panelFiles').classList.contains('hidden'), false, 'aba abriu');

    const listadas = calls.filter((c) => c.name === 'sftpList');
    assert.strictEqual(listadas.length, 1, 'carregou ao abrir a aba');
    assert.strictEqual(listadas[0].args[0], null, 'pede a pasta inicial do usuário');
    assert.strictEqual(el('sftpPath').textContent, '/home/deploy');
    ok('conectar + abrir a aba carrega a pasta inicial uma unica vez');
  }

  // --- a listagem virou itens na tela --------------------------------------
  {
    const itens = el('sftpList').children;
    assert.strictEqual(itens.length, 2);

    const pasta = itens[0];
    assert.strictEqual(pasta.classList.contains('dir'), true, 'pasta primeiro');
    assert.strictEqual(pasta.find('sftp-name').textContent, 'projetos');
    assert.strictEqual(pasta.find('sftp-name').tagName, 'BUTTON', 'pasta é clicável');

    const arquivo = itens[1];
    assert.strictEqual(arquivo.find('sftp-name').textContent, 'notas.txt');
    assert.strictEqual(arquivo.find('sftp-name').tagName, 'SPAN', 'arquivo não navega');
    assert.strictEqual(arquivo.find('sftp-size').textContent, '2.0 KiB');

    // Só arquivo tem "Baixar"; os dois têm "Renomear" e "Apagar".
    const rotulos = (item) => item.find('sftp-actions').children.map((b) => b.textContent);
    assert.deepStrictEqual(rotulos(arquivo), ['Baixar', 'Renomear', 'Apagar']);
    assert.deepStrictEqual(rotulos(pasta), ['Renomear', 'Apagar']);
    ok('listagem renderiza tipo, tamanho e acoes certas por item');
  }

  // --- navegar para dentro e voltar ----------------------------------------
  {
    await el('sftpList').children[0].find('sftp-name').fire('click');
    const ultima = calls.filter((c) => c.name === 'sftpList').pop();
    assert.strictEqual(ultima.args[0], '/home/deploy/projetos', 'caminho POSIX montado na mão');
    assert.strictEqual(el('sftpPath').textContent, '/home/deploy/projetos');
    assert.strictEqual(el('btnSftpUp').disabled, false, 'botão de subir liberado');

    await el('btnSftpUp').fire('click');
    assert.strictEqual(calls.filter((c) => c.name === 'sftpList').pop().args[0], '/home/deploy');
    ok('navegar para subpasta e voltar usa o caminho que o servidor devolveu');
  }

  // --- criar pasta: o diálogo de nome é do app -----------------------------
  {
    const acao = el('btnSftpMkdir').fireOpen('click');
    await acao.ready;
    assert.strictEqual(el('nameModal').classList.contains('hidden'), false, 'diálogo abriu');

    el('nameInput').value = '  relatórios  ';
    await el('nameForm').fire('submit');
    await acao.done;

    const chamada = calls.filter((c) => c.name === 'sftpMkdir').pop();
    assert.deepStrictEqual(chamada.args, ['/home/deploy', 'relatórios'], 'espaços nas pontas saem');
    assert.strictEqual(el('nameModal').classList.contains('hidden'), true, 'diálogo fechou');
    assert.strictEqual(
      calls.filter((c) => c.name === 'sftpList').pop().args[0],
      '/home/deploy',
      'recarrega a pasta'
    );
    ok('criar pasta coleta o nome no dialogo do app e recarrega');
  }

  // --- cancelar o diálogo não chama nada -----------------------------------
  {
    const antes = calls.length;
    const acao = el('btnSftpMkdir').fireOpen('click');
    await acao.ready;
    await el('btnNameCancel').fire('click');
    await acao.done;
    assert.strictEqual(calls.length, antes, 'nenhuma chamada ao cancelar');
    assert.strictEqual(el('nameModal').classList.contains('hidden'), true);
    ok('cancelar o dialogo de nome nao chama o processo principal');
  }

  // --- erro do processo principal aparece na tela --------------------------
  {
    terminalAPI.sftpMkdir = record('sftpMkdir', { ok: false, error: 'Sem permissão de acesso "/home".' });
    const acao = el('btnSftpMkdir').fireOpen('click');
    await acao.ready;
    el('nameInput').value = 'negada';
    await el('nameForm').fire('submit');
    await acao.done;

    assert.match(el('sftpMessage').textContent, /Sem permissão/);
    assert.strictEqual(el('sftpMessage').classList.contains('error'), true);
    ok('erro devolvido pelo processo principal e mostrado ao usuario');
  }

  // --- download: só pede; o destino é escolhido em diálogo nativo ----------
  {
    const arquivo = el('sftpList').children[1];
    await arquivo.find('sftp-actions').children[0].fire('click');
    const chamada = calls.filter((c) => c.name === 'sftpDownload').pop();
    assert.deepStrictEqual(chamada.args, ['/home/deploy/notas.txt'],
      'o Renderer manda só o caminho remoto; nenhum caminho local sai daqui');
    ok('baixar envia apenas o caminho remoto');
  }

  // --- progresso e conclusão ----------------------------------------------
  {
    listeners.sftpTransfer({
      id: 7,
      direction: 'download',
      name: 'notas.txt',
      remotePath: '/home/deploy/notas.txt',
      transferred: 512,
      total: 2048,
      status: 'running',
      error: null,
    });
    await new Promise((r) => setImmediate(r));

    assert.strictEqual(el('sftpTransfersSection').classList.contains('hidden'), false);
    assert.strictEqual(el('sftpBadge').textContent, '1', 'distintivo mostra 1 em andamento');
    assert.strictEqual(el('sftpBadge').classList.contains('hidden'), false);

    const linha = el('sftpTransfers').children[0];
    assert.strictEqual(linha.find('sftp-progress-fill').style.width, '25.0%');
    assert.match(linha.find('sftp-transfer-stats').textContent, /512 B de 2\.0 KiB \(25%\)/);
    assert.ok(linha.findAll('btn').some((b) => b.textContent === 'Cancelar'), 'dá para cancelar');

    listeners.sftpTransfer({
      id: 7,
      direction: 'download',
      name: 'notas.txt',
      remotePath: '/home/deploy/notas.txt',
      transferred: 2048,
      total: 2048,
      status: 'done',
      error: null,
    });
    await new Promise((r) => setImmediate(r));

    const feito = el('sftpTransfers').children[0];
    assert.strictEqual(feito.classList.contains('done'), true);
    assert.match(feito.find('sftp-transfer-stats').textContent, /concluído/);
    assert.strictEqual(el('sftpBadge').classList.contains('hidden'), true, 'nada mais em andamento');
    assert.ok(!feito.findAll('btn').some((b) => b.textContent === 'Cancelar'), 'não cancela o que terminou');
    ok('progresso, conclusao e distintivo da aba acompanham a transferencia');
  }

  // --- envio concluído recarrega a pasta à vista, e só ela -----------------
  {
    const antes = calls.filter((c) => c.name === 'sftpList').length;

    // Em outra pasta: não recarrega.
    listeners.sftpTransfer({
      id: 8, direction: 'upload', name: 'outro.txt',
      remotePath: '/tmp/outro.txt', transferred: 1, total: 1, status: 'done', error: null,
    });
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(calls.filter((c) => c.name === 'sftpList').length, antes, 'pasta diferente, nada a fazer');

    // Na pasta à vista: recarrega.
    listeners.sftpTransfer({
      id: 9, direction: 'upload', name: 'aqui.txt',
      remotePath: '/home/deploy/aqui.txt', transferred: 1, total: 1, status: 'done', error: null,
    });
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(calls.filter((c) => c.name === 'sftpList').length, antes + 1);
    ok('envio concluido recarrega apenas a pasta que esta a vista');
  }

  // --- falha de transferência mostra o motivo ------------------------------
  {
    listeners.sftpTransfer({
      id: 10, direction: 'upload', name: 'grande.bin',
      remotePath: '/home/deploy/grande.bin', transferred: 10, total: 100,
      status: 'error', error: 'A conexão com o servidor foi perdida.',
    });
    await new Promise((r) => setImmediate(r));

    const linha = el('sftpTransfers').children.find((c) => c.find('sftp-transfer-error'));
    assert.ok(linha, 'linha com erro renderizada');
    assert.match(linha.find('sftp-transfer-error').textContent, /conexão com o servidor foi perdida/);
    assert.strictEqual(linha.classList.contains('error'), true);
    ok('transferencia que falha mostra o motivo na linha');
  }

  // --- apagar passa pela confirmação nativa e respeita o cancelamento ------
  {
    terminalAPI.sftpDelete = record('sftpDelete', { ok: true, canceled: true });
    const antes = calls.filter((c) => c.name === 'sftpList').length;

    const arquivo = el('sftpList').children[1];
    await arquivo.find('sftp-actions').children[2].fire('click');

    assert.deepStrictEqual(
      calls.filter((c) => c.name === 'sftpDelete').pop().args,
      ['/home/deploy/notas.txt']
    );
    assert.strictEqual(
      calls.filter((c) => c.name === 'sftpList').length,
      antes,
      'confirmação recusada: nada é recarregado'
    );
    ok('apagar respeita o cancelamento da confirmacao nativa');
  }

  // --- desconectar limpa o painel -----------------------------------------
  {
    listeners.status({ status: 'disconnected', message: 'Conexão SSH encerrada.' });
    await new Promise((r) => setImmediate(r));

    assert.strictEqual(el('sftpList').children.length, 0, 'listagem esquecida');
    assert.strictEqual(el('sftpPath').textContent, '/');
    assert.match(el('sftpMessage').textContent, /Conecte-se a um servidor/);
    assert.strictEqual(el('btnSftpUpload').disabled, true);

    const antes = calls.filter((c) => c.name === 'sftpList').length;
    await el('btnSftpReload').fire('click');
    assert.strictEqual(calls.filter((c) => c.name === 'sftpList').length, antes, 'não consulta sem sessão');
    ok('desconectar limpa o painel e bloqueia novas consultas');
  }

  console.log(`\n${passed} grupos de teste passaram.`);
})().catch((err) => {
  console.error('\nFALHOU:', err);
  process.exit(1);
});
