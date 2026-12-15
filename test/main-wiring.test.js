// Fiação do processo principal, com um Electron falso.
//
// Por que existe: `node --check` valida sintaxe e não executa nada, e o
// `main.js` só roda dentro do Electron — então um erro como chamar
// `sftpHandler` antes da linha que o declara (zona morta temporal de `const`)
// passa por todos os testes e aparece só no `npm start`, como
// `ReferenceError: Cannot access 'sftpHandler' before initialization`.
//
// Aqui o módulo `electron` é substituído por um dublê, o `main.js` é
// carregado de verdade e o corpo inteiro de `setupIpcBridge` e `createWindow`
// é executado. Também confere que cada canal que o preload chama tem um
// handler do outro lado, e vice-versa.
const assert = require('assert');
const Module = require('module');
const path = require('path');

const { makeTmp: tmp } = require('./helpers/tmp');

let passed = 0;
function ok(name) {
  passed++;
  console.log(`  ok  ${name}`);
}

/* ------------------------------------------------------- Electron falso */

const registrados = { on: [], handle: [] };
const janelas = [];
let menuDefinido = null;

function fakeWebContents() {
  return {
    on() {}, once() {}, send() {}, getURL: () => '', setWindowOpenHandler() {},
    session: { setPermissionRequestHandler() {} },
  };
}

class FakeBrowserWindow {
  constructor(options) {
    this.options = options;
    this.webContents = fakeWebContents();
    this.handlers = new Map();
    janelas.push(this);
  }
  on(event, handler) { this.handlers.set(event, handler); }
  once() {}
  loadFile() {}
  maximize() { this.maximized = true; }
  isMaximized() { return Boolean(this.maximized); }
  isDestroyed() { return false; }
  destroy() {}
  setTitle(t) { this.title = t; }
  getNormalBounds() { return { x: 0, y: 0, width: 1000, height: 700 }; }
  static getAllWindows() { return janelas; }
}

const userData = tmp('mainwire-');

const electronStub = {
  app: {
    _ready: null,
    on() {},
    whenReady() { return Promise.resolve(); },
    quit() {},
    getPath(name) { return name === 'downloads' ? userData : userData; },
    setPath() {},
  },
  BrowserWindow: FakeBrowserWindow,
  Menu: {
    buildFromTemplate: (template) => ({ template }),
    setApplicationMenu: (menu) => { menuDefinido = menu; },
  },
  ipcMain: {
    on(channel) { registrados.on.push(channel); },
    handle(channel) { registrados.handle.push(channel); },
  },
  dialog: {
    showMessageBox: async () => ({ response: 0 }),
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    showSaveDialog: async () => ({ canceled: true, filePath: null }),
  },
  screen: {
    getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }],
  },
  session: { defaultSession: { setPermissionRequestHandler() {} } },
  shell: { openExternal: async () => {}, trashItem: async () => {} },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => false,
    getSelectedStorageBackend: () => 'basic_text',
  },
  contextBridge: { exposeInMainWorld(_nome, api) { electronStub._api = api; } },
  ipcRenderer: {
    _canais: { invoke: [], send: [], on: [] },
    invoke(channel) { this._canais.invoke.push(channel); return Promise.resolve({ ok: true }); },
    send(channel) { this._canais.send.push(channel); },
    on(channel) { this._canais.on.push(channel); },
    removeListener() {},
  },
};

const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'electron') return electronStub;
  return originalLoad.call(this, request, ...rest);
};

(async () => {
  // --- o main.js carrega e a fiação roda inteira ---------------------------
  {
    // Qualquer erro dentro do `whenReady` virava rejeição não tratada no app
    // real; aqui ela derruba o teste, que é o ponto.
    const falhas = [];
    process.on('unhandledRejection', (err) => falhas.push(err));

    require(path.join(__dirname, '..', 'src', 'main', 'main.js'));

    // O corpo do whenReady é async e lê o estado da janela do disco, então
    // não bastam alguns ticks: espera a janela aparecer, com teto.
    const limite = Date.now() + 5000;
    while (janelas.length === 0 && falhas.length === 0 && Date.now() < limite) {
      await new Promise((r) => setTimeout(r, 20));
    }

    assert.deepStrictEqual(falhas.map((e) => e.message), [], 'rejeição não tratada no whenReady');
    assert.strictEqual(janelas.length, 1, 'a janela foi criada');
    assert.ok(menuDefinido, 'o menu da aplicação foi definido');
    ok('main.js carrega, registra o IPC e cria a janela sem erro em execução');
  }

  // --- a janela recebeu o que precisa --------------------------------------
  {
    const janela = janelas[0];
    assert.ok(janela.options.webPreferences.contextIsolation, 'contextIsolation');
    assert.strictEqual(janela.options.webPreferences.nodeIntegration, false, 'nodeIntegration');
    assert.ok(janela.options.webPreferences.sandbox, 'sandbox');
    assert.ok(janela.handlers.has('close'), 'handler de close, que pede confirmação');
    assert.ok(janela.handlers.has('closed'), 'handler de closed');
    ok('a janela nasce com contextIsolation, sandbox e o aviso de fechamento');
  }

  // --- o menu tem os itens prometidos --------------------------------------
  {
    const rotulos = menuDefinido.template.flatMap((m) => (m.submenu || []).map((i) => i.label || i.role));
    for (const esperado of ['Conectar', 'Desconectar', 'Preferências', 'Diminuir fonte', 'Tamanho padrão']) {
      assert.ok(rotulos.includes(esperado), `falta "${esperado}" no menu`);
    }

    // Ctrl+C e Ctrl+V não podem estar: num terminal, Ctrl+C vai para o
    // processo remoto, e um acelerador de menu captura a tecla antes.
    const aceleradores = menuDefinido.template
      .flatMap((m) => (m.submenu || []).map((i) => i.accelerator))
      .filter(Boolean);
    for (const proibido of ['CmdOrCtrl+C', 'CmdOrCtrl+V']) {
      assert.ok(!aceleradores.includes(proibido), `${proibido} não pode virar atalho de menu`);
    }

    // Copiar e colar também não: um acelerador de menu vale para a janela
    // inteira e dispararia com o foco no campo de senha, colando no PTY. O
    // atalho é tratado dentro do terminal, onde o foco está certo.
    for (const proibido of ['CmdOrCtrl+Shift+C', 'CmdOrCtrl+Shift+V']) {
      assert.ok(!aceleradores.includes(proibido),
        `${proibido} não pode ser acelerador de menu: vale para a janela inteira`);
    }
    for (const esperado of ['Copiar seleção do terminal (Ctrl+Shift+C)', 'Colar no terminal (Ctrl+Shift+V)']) {
      assert.ok(rotulos.includes(esperado), `falta "${esperado}" no menu Editar`);
    }
    ok('menu tem os itens esperados e não sequestra Ctrl+C nem Ctrl+V');
  }

  // --- todo canal que o preload chama tem handler do outro lado -------------
  //
  // É a checagem que pega nome de canal digitado diferente dos dois lados —
  // que, como o erro de ordem acima, só apareceria usando o app.
  {
    delete require.cache[require.resolve(path.join(__dirname, '..', 'src', 'preload', 'preload.js'))];
    require(path.join(__dirname, '..', 'src', 'preload', 'preload.js'));

    const api = electronStub._api;
    assert.ok(api && typeof api === 'object', 'o preload expôs a API');

    // Chama cada método com argumentos de enchimento só para descobrir em que
    // canal ele fala. O ipcRenderer é falso, então nada acontece de fato.
    for (const [nome, fn] of Object.entries(api)) {
      if (typeof fn !== 'function') continue;
      try {
        fn(nome.startsWith('on') ? () => {} : 'x', 'y', 'z');
      } catch (_) {
        // Um método que exige um formato específico de argumento tudo bem
        // falhar aqui; o que importa é o canal que ele chegou a registrar.
      }
    }

    const doPreload = new Set([
      ...electronStub.ipcRenderer._canais.invoke,
      ...electronStub.ipcRenderer._canais.send,
    ]);
    const doMain = new Set([...registrados.on, ...registrados.handle]);

    const semHandler = [...doPreload].filter((c) => !doMain.has(c));
    assert.deepStrictEqual(semHandler, [], 'canais que o preload chama e o main não registra');

    assert.ok(doPreload.size >= 20, `esperava vários canais, achei ${doPreload.size}`);
    ok(`${doPreload.size} canais chamados pelo preload, todos com handler no main`);
  }

  // --- e os eventos que o main manda têm quem escute -----------------------
  {
    const escutados = new Set(electronStub.ipcRenderer._canais.on);
    for (const esperado of [
      'ssh:incoming-data', 'ssh:status-change', 'ssh:host-key-prompt', 'ssh:host-key-changed',
      'menu:connect', 'menu:disconnect', 'menu:options', 'menu:zoom',
      'queue:item', 'tunnel:opened',
    ]) {
      assert.ok(escutados.has(esperado), `o preload não escuta ${esperado}`);
    }
    ok('os eventos que o processo principal emite têm assinante no preload');
  }

  console.log(`\n${passed} grupos de teste passaram.`);
  process.exit(0);
})().catch((err) => {
  console.error('\nFALHOU:', err);
  process.exit(1);
});
