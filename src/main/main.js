/**
 * Main Process - Inicialização do ciclo de vida da janela Electron
 * e ponte IPC bidirecional com o serviço de SSH.
 */
const { app, BrowserWindow, ipcMain, dialog, session, shell } = require('electron');
const path = require('path');
const { SshService } = require('./ssh-service');
const { KnownHostsStore } = require('./known-hosts');
const { SettingsStore, toXtermOptions, THEME_PRESETS } = require('./settings-store');
const { PortForwarder } = require('./port-forwarder');
const {
  appUrlFor,
  sameDocument,
  isTrustedSender,
  parseExternalUrl,
  hardenWebContents,
  denyAllPermissions,
} = require('./security');

const INDEX_PATH = path.join(__dirname, '../renderer/index.html');
const APP_URL = appUrlFor(INDEX_PATH);

let mainWindow = null;
let sshService = null;
let settingsStore = null;
let portForwarder = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1000,
    height: 700,
    minWidth: 700,
    minHeight: 500,
    title: 'Protótipo SSH Terminal - Electron + ssh2 + xterm.js',
    backgroundColor: '#181a1f',
    webPreferences: {
      preload: path.join(__dirname, '../preload/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // Sandbox do Chromium ativo. O preload continua funcionando porque
      // contextBridge e ipcRenderer estão disponíveis em preload sandboxed —
      // o que não vale para módulos Node em geral.
      sandbox: true,
    },
  });

  mainWindow.loadFile(INDEX_PATH);

  mainWindow.on('closed', () => {
    if (sshService) {
      sshService.disconnect();
    }
    mainWindow = null;
  });
}

function logBlocked(kind, detail) {
  console.warn(`[segurança] bloqueado: ${kind}${detail ? ` -> ${String(detail).slice(0, 200)}` : ''}`);
}

/**
 * Envia ao Renderer apenas se a janela ainda mostra o app. Saída do terminal
 * e eventos de túnel nunca devem chegar a outro documento.
 */
function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    const wc = mainWindow.webContents;
    if (sameDocument(wc.getURL(), APP_URL)) {
      wc.send(channel, payload);
    }
  }
}

/**
 * Registro de canais IPC que só aceita mensagens do index.html do app, no
 * frame principal. A navegação já é bloqueada em security.js; esta checagem é
 * a segunda camada, caso algum documento estranho chegue à janela mesmo assim.
 */
function onTrusted(channel, listener) {
  ipcMain.on(channel, (event, ...args) => {
    if (!isTrustedSender(event, APP_URL)) {
      logBlocked(`IPC ${channel}`, event.senderFrame && event.senderFrame.url);
      return;
    }
    listener(event, ...args);
  });
}

function handleTrusted(channel, handler) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!isTrustedSender(event, APP_URL)) {
      logBlocked(`IPC ${channel}`, event.senderFrame && event.senderFrame.url);
      throw new Error('Origem não autorizada.');
    }
    return handler(event, ...args);
  });
}

// Configuração dos canais de comunicação IPC
function setupIpcBridge() {
  // 1. Conexão SSH solicitada pelo Renderer
  onTrusted('ssh:connect', (event, config) => {
    sshService.connect(config);
  });

  // 2. Envio de dados do xterm (Renderer) -> PTY remoto
  onTrusted('ssh:data', (event, data) => {
    sshService.sendData(data);
  });

  // 3. Redimensionamento de janela e colunas/linhas
  onTrusted('ssh:resize', (event, { cols, rows }) => {
    sshService.resize(cols, rows);
  });

  // 4. Desconexão manual solicitada pelo Renderer
  onTrusted('ssh:disconnect', () => {
    sshService.disconnect();
  });

  // 5. Decisão do usuário sobre a chave de um host desconhecido
  onTrusted('ssh:host-key-response', (event, accepted) => {
    sshService.resolveHostKeyPrompt(accepted);
  });

  // 6. Remoção deliberada de uma identidade registrada
  handleTrusted('ssh:forget-host', async (event, { host, port }) => {
    return sshService.forgetHost(host, port);
  });

  // 7. Preferências de aparência e comportamento do terminal.
  //    Cada resposta devolve tanto as preferências normalizadas quanto as
  //    opções já traduzidas para o xterm.js, para que o Renderer não precise
  //    conhecer o formato da biblioteca.
  handleTrusted('settings:get', async () => {
    const settings = await settingsStore.load();
    return { settings, xterm: toXtermOptions(settings), presets: THEME_PRESETS };
  });

  handleTrusted('settings:save', async (event, incoming) => {
    const settings = await settingsStore.save(incoming);
    return { settings, xterm: toXtermOptions(settings) };
  });

  handleTrusted('settings:reset', async () => {
    const settings = await settingsStore.reset();
    return { settings, xterm: toXtermOptions(settings) };
  });

  // 8. Túneis (port forwarding local). O Renderer envia apenas porta local,
  //    host e porta de destino; a validação e o endereço de escuta
  //    (sempre 127.0.0.1) são decididos aqui, no processo principal.
  //    Erros voltam como { ok: false, error } porque exceções em invoke
  //    chegam ao Renderer com o texto embrulhado pelo Electron.
  handleTrusted('tunnel:start', async (event, rule) => {
    try {
      return { ok: true, tunnel: await portForwarder.start(rule) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  handleTrusted('tunnel:stop', async (event, id) => {
    return portForwarder.stop(Number(id));
  });

  handleTrusted('tunnel:list', async () => portForwarder.list());

  // 9. Links clicados no terminal (hyperlinks OSC 8 que o servidor imprime).
  //    Abrem no navegador do sistema, nunca numa janela do app, e só depois
  //    de uma confirmação nativa que mostra a URL inteira — o texto visível
  //    do link pode ser diferente do destino.
  handleTrusted('shell:open-link', async (event, raw) => {
    const url = parseExternalUrl(raw);
    if (!url) {
      logBlocked('link', raw);
      return false;
    }

    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      buttons: ['Cancelar', 'Abrir no navegador'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      title: 'Abrir link externo',
      message: 'Abrir este link no navegador?',
      detail: `${url.href}\n\nO link veio da saída do terminal, ou seja, do servidor remoto.`,
    });
    if (response !== 1) {
      return false;
    }

    await shell.openExternal(url.href);
    return true;
  });

  // Relé de eventos do SshService -> Renderer (via webContents)
  sshService.on('data', (data) => sendToRenderer('ssh:incoming-data', data));
  sshService.on('status', (info) => sendToRenderer('ssh:status-change', info));
  sshService.on('error', (err) => sendToRenderer('ssh:error', err));

  // Verificação de host: pedido de confirmação e alerta de chave trocada
  sshService.on('host-key-prompt', (info) => sendToRenderer('ssh:host-key-prompt', info));
  sshService.on('host-key-changed', (info) => sendToRenderer('ssh:host-key-changed', info));

  // Túneis: abertura, mudança de contadores, falha de conexão e fechamento
  portForwarder.on('tunnel-opened', (info) => sendToRenderer('tunnel:opened', info));
  portForwarder.on('tunnel-update', (info) => sendToRenderer('tunnel:update', info));
  portForwarder.on('tunnel-error', (info) => sendToRenderer('tunnel:error', info));
  portForwarder.on('tunnel-closed', (info) => sendToRenderer('tunnel:closed', info));
}

// Todo webContents criado — a janela principal e qualquer outro — recebe as
// mesmas restrições: nada de navegar, abrir janelas ou anexar webviews.
app.on('web-contents-created', (_event, contents) => {
  hardenWebContents(contents, { appUrl: APP_URL, onBlocked: logBlocked });
});

app.whenReady().then(() => {
  denyAllPermissions(session.defaultSession, logBlocked);

  // app.getPath('userData') só está disponível depois do app pronto.
  const userData = app.getPath('userData');
  portForwarder = new PortForwarder();
  sshService = new SshService(new KnownHostsStore(path.join(userData, 'known-hosts.json')), portForwarder);
  settingsStore = new SettingsStore(path.join(userData, 'settings.json'));

  setupIpcBridge();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (sshService) {
    sshService.disconnect();
  }
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
