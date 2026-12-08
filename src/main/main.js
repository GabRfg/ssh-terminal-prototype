/**
 * Main Process - Inicialização do ciclo de vida da janela Electron
 * e ponte IPC bidirecional com o serviço de SSH.
 */
const { app, BrowserWindow, ipcMain, dialog, safeStorage, session, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const { SshService } = require('./ssh-service');
const { KnownHostsStore } = require('./known-hosts');
const { SettingsStore, toXtermOptions, THEME_PRESETS } = require('./settings-store');
const { PortForwarder } = require('./port-forwarder');
const { SftpService } = require('./sftp-service');
const { LocalFiles } = require('./local-files');
const { ProfileStore } = require('./profile-store');
const { TransferQueue, formatBytes } = require('./transfer-queue');
const { checkLocalName, displayName } = require('./file-names');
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
let sftpService = null;
let localFiles = null;
let profileStore = null;
let transferQueue = null;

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

/**
 * Diálogos nativos um de cada vez. Duas transferências podem esbarrar em
 * conflitos ao mesmo tempo; empilhar diálogos modais deixaria o usuário
 * respondendo sem saber a qual arquivo.
 */
let dialogChain = Promise.resolve();
function serialDialog(open) {
  const run = dialogChain.then(open, open);
  dialogChain = run.catch(() => {});
  return run;
}

/** Arquivo já existe no destino: substituir, manter os dois, pular ou cancelar. */
function askConflict({ name, where, target }) {
  return serialDialog(async () => {
    const { response, checkboxChecked } = await dialog.showMessageBox(mainWindow, {
      type: 'question',
      buttons: ['Substituir', 'Manter os dois', 'Pular', 'Cancelar'],
      defaultId: 2,
      cancelId: 3,
      noLink: true,
      title: 'Arquivo já existe',
      message: `"${name}" já existe ${where}.`,
      detail: `${target}\n\n"Manter os dois" grava o novo como "nome (1).ext". "Cancelar" interrompe o restante deste lote.`,
      checkboxLabel: 'Fazer o mesmo nos demais conflitos deste lote',
      checkboxChecked: false,
    });
    return { action: ['overwrite', 'rename', 'skip', 'cancel'][response] || 'cancel', applyToAll: checkboxChecked };
  });
}

/** Resumo antes de uma pasta grande ou com itens que serão pulados. */
function confirmBatch(summary) {
  return serialDialog(async () => {
    const verb = summary.direction === 'download' ? 'Baixar' : 'Enviar';
    const lines = [`${summary.files} arquivo(s), ${formatBytes(summary.bytes)}`, `Destino: ${summary.destination}`];
    if (summary.skipped > 0) {
      lines.push('', `${summary.skipped} item(ns) serão pulados:`);
      for (const s of summary.skippedSample) lines.push(`  • ${s.name} — ${s.reason}`);
      if (summary.skipped > summary.skippedSample.length) lines.push('  • ...');
    }
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: summary.skipped > 0 ? 'warning' : 'question',
      buttons: ['Cancelar', verb],
      defaultId: 1,
      cancelId: 0,
      noLink: true,
      title: `${verb} "${summary.label}"`,
      message: `${verb} "${summary.label}"?`,
      detail: lines.join('\n'),
    });
    return response === 1;
  });
}

/** Confirmação nativa de exclusão, com os itens listados. */
async function confirmDelete(where, items, note) {
  const shown = items.slice(0, 10).map((p) => `  • ${String(p).slice(0, 300)}`);
  if (items.length > 10) shown.push(`  • ... e mais ${items.length - 10}`);
  const { response } = await serialDialog(() => dialog.showMessageBox(mainWindow, {
    type: 'warning',
    buttons: ['Cancelar', 'Apagar'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    title: `Apagar ${where}`,
    message: `Apagar ${items.length === 1 ? 'este item' : `${items.length} itens`} ${where}?`,
    detail: `${shown.join('\n')}\n\n${note}`,
  }));
  return response === 1;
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
/**
 * Adaptador do `safeStorage` para o ProfileStore.
 *
 * O `safeStorage` cifra com uma chave do sistema operacional: DPAPI no
 * Windows, Keychain no macOS, chaveiro da sessão no Linux. A chave pertence
 * ao usuário do SO, então o arquivo copiado para outra máquina não decifra.
 *
 * O caso do Linux merece a checagem explícita abaixo: sem um chaveiro
 * disponível, o Chromium cai num backend chamado `basic_text`, que embaralha
 * com uma chave fixa e conhecida. Isso é ofuscação, não cifra — guardar uma
 * senha de SSH ali seria guardá-la praticamente em claro, enquanto a
 * interface diria "senha salva com segurança". Melhor recusar e explicar.
 */
function makeSecrets() {
  let unavailableReason = null;

  return {
    get reason() {
      return unavailableReason;
    },

    async available() {
      if (process.platform === 'linux') {
        const backend = safeStorage.getSelectedStorageBackend();
        if (backend === 'basic_text' || backend === 'unknown') {
          unavailableReason =
            'esta sessão não tem um chaveiro do sistema (gnome-keyring ou kwallet), '
            + 'e sem ele o Electron guardaria a senha praticamente em claro.';
          return false;
        }
      }

      if (!(await safeStorage.isAsyncEncryptionAvailable())) {
        unavailableReason = 'a cifra do sistema operacional não está disponível nesta máquina.';
        return false;
      }

      unavailableReason = null;
      return true;
    },

    async encrypt(text) {
      return safeStorage.encryptStringAsync(text);
    },

    async decrypt(buffer) {
      const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(buffer);
      return { value: result, shouldReEncrypt };
    },
  };
}

/**
 * Monta a configuração que vai para o SshService.
 *
 * Com `profileId`, host, porta, usuário e senha saem do store — nada disso é
 * lido do que o Renderer mandou. É o que impede um Renderer comprometido de
 * apontar um perfil salvo para outro servidor e colher a senha no caminho:
 * ele escolhe QUAL perfil usar, nunca para onde ele aponta.
 *
 * Do Renderer vêm apenas as dimensões do terminal.
 */
async function resolveConnectConfig(incoming) {
  const raw = incoming && typeof incoming === 'object' ? incoming : {};
  const cols = Number(raw.cols) || 80;
  const rows = Number(raw.rows) || 24;

  if (typeof raw.profileId === 'string' && raw.profileId) {
    const cred = await profileStore.credentials(raw.profileId);
    if (cred.password === undefined) {
      throw new Error(
        'Este perfil não tem senha salva, ou ela não pôde ser lida nesta máquina. '
        + 'Digite a senha e conecte.'
      );
    }
    return { ...cred, cols, rows };
  }

  return {
    host: raw.host,
    port: raw.port,
    username: raw.username,
    password: raw.password,
    cols,
    rows,
  };
}

function setupIpcBridge() {
  // 1. Conexão SSH solicitada pelo Renderer
  onTrusted('ssh:connect', async (event, config) => {
    try {
      sshService.connect(await resolveConnectConfig(config));
    } catch (err) {
      // Perfil apagado entre listar e conectar, ou segredo que não decifra.
      sendToRenderer('ssh:error', { stage: 'init', error: err.message });
      sendToRenderer('ssh:status-change', { status: 'error', message: err.message });
    }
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

  // 10. Arquivos (SFTP) — painel duplo.
  //
  //     Lado REMOTO: caminhos vêm do Renderer e são validados no SftpService;
  //     o servidor aplica as permissões do usuário autenticado.
  //
  //     Lado LOCAL: o Renderer só alcança pastas que o usuário autorizou num
  //     diálogo nativo (LocalFiles). Todo caminho local é conferido lá, pelo
  //     caminho escrito e pelo real, com .ssh, AppData e afins bloqueados.
  //     Nomes vindos do servidor só viram arquivo depois das regras do
  //     Windows (file-names.js). Apagar, aqui ou lá, pede confirmação nativa.
  //
  //     Erros voltam como { ok: false, error } pelo mesmo motivo dos túneis.
  const sftpHandler = (channel, fn) =>
    handleTrusted(channel, async (event, ...args) => {
      try {
        return { ok: true, ...(await fn(...args)) };
      } catch (err) {
        return { ok: false, error: err.message, code: err.code };
      }
    });

  const asList = (value, max = 1000) => {
    const list = Array.isArray(value) ? value : [value];
    if (list.length === 0 || list.length > max) {
      throw new Error('Seleção inválida.');
    }
    return list.map(String);
  };

  // --- remoto -------------------------------------------------------------
  sftpHandler('sftp:list', async (dir) => {
    const listing = await sftpService.list(dir);
    // Marca o que não pode virar arquivo nesta máquina, com o nome em forma
    // visível. A interface mostra o aviso; quem recusa de fato é a fila.
    listing.entries = listing.entries.map((e) => {
      const check = checkLocalName(e.name);
      return { ...e, displayName: displayName(e.name), unsafe: check.ok ? null : check.reason };
    });
    return { listing };
  });

  sftpHandler('sftp:mkdir', async ({ dir, name } = {}) => ({
    path: await sftpService.mkdir(dir, name),
  }));

  sftpHandler('sftp:rename', async ({ path: target, name } = {}) => ({
    path: await sftpService.rename(target, name),
  }));

  // A exclusão pede confirmação nativa com os caminhos: não depende de a
  // interface ter perguntado, nem de ela dizer a verdade.
  sftpHandler('sftp:delete', async ({ paths } = {}) => {
    const list = asList(paths, 200);
    const ok = await confirmDelete('no servidor', list.map((p) => displayName(p)), 'Esta ação não pode ser desfeita. Pastas só são apagadas se estiverem vazias.');
    if (!ok) {
      return { canceled: true };
    }
    const errors = [];
    for (const p of list) {
      try {
        await sftpService.remove(p);
        transferQueue.emit('log', { time: Date.now(), level: 'info', message: `Apagado no servidor: ${displayName(p)}` });
      } catch (err) {
        errors.push(`${displayName(path.posix.basename(p))}: ${err.message}`);
      }
    }
    return { canceled: false, errors };
  });

  // "Baixar como...": destino escolhido num diálogo nativo de salvar.
  sftpHandler('sftp:download-as', async ({ path: remote } = {}) => {
    const entry = await sftpService.statEntry(String(remote));
    if (entry.type !== 'file') {
      throw new Error('"Baixar como..." funciona com um arquivo. Para pastas, use a transferência entre os painéis.');
    }
    const base = path.posix.basename(entry.path);
    const safe = checkLocalName(base).ok ? base : 'arquivo';
    const { canceled, filePath } = await serialDialog(() => dialog.showSaveDialog(mainWindow, {
      title: 'Baixar como',
      defaultPath: path.join(app.getPath('downloads'), safe),
    }));
    if (canceled || !filePath) {
      return { canceled: true };
    }
    return { canceled: false, batch: transferQueue.enqueueDownloadTo(entry, filePath) };
  });

  // "Enviar de outra pasta...": arquivos escolhidos num diálogo nativo, mesmo
  // fora das pastas autorizadas — foi o usuário quem apontou cada um.
  sftpHandler('sftp:upload-from', async ({ dir } = {}) => {
    const { canceled, filePaths } = await serialDialog(() => dialog.showOpenDialog(mainWindow, {
      title: 'Enviar arquivos para o servidor',
      properties: ['openFile', 'multiSelections'],
    }));
    if (canceled || !filePaths.length) {
      return { canceled: true };
    }
    const sources = [];
    for (const file of filePaths) {
      const st = await fs.promises.lstat(file);
      if (st.isFile()) sources.push({ abs: file, type: 'file', size: st.size });
    }
    return { canceled: false, batch: await transferQueue.enqueueUpload(sources, String(dir)) };
  });

  // --- local ----------------------------------------------------------------
  sftpHandler('local:roots', async () => ({ roots: await localFiles.listRoots() }));

  // Única forma de autorizar uma pasta: o usuário escolhe no diálogo nativo.
  sftpHandler('local:add-root', async () => {
    const { canceled, filePaths } = await serialDialog(() => dialog.showOpenDialog(mainWindow, {
      title: 'Autorizar pasta local para o SFTP',
      defaultPath: LocalFiles.defaultPickerPath(),
      properties: ['openDirectory', 'createDirectory'],
      buttonLabel: 'Usar esta pasta',
    }));
    if (canceled || !filePaths[0]) {
      return { canceled: true };
    }
    const root = await localFiles.addRoot(filePaths[0]);
    transferQueue.emit('log', { time: Date.now(), level: 'info', message: `Pasta local autorizada: ${root}` });
    return { canceled: false, root };
  });

  // Retirar uma autorização só reduz acesso: não precisa de diálogo.
  sftpHandler('local:remove-root', async ({ path: root } = {}) => ({
    removed: await localFiles.removeRoot(String(root)),
  }));

  sftpHandler('local:list', async (dir) => ({ listing: await localFiles.list(String(dir)) }));

  sftpHandler('local:mkdir', async ({ dir, name } = {}) => ({
    path: await localFiles.mkdir(String(dir), String(name)),
  }));

  sftpHandler('local:rename', async ({ path: target, name } = {}) => ({
    path: await localFiles.rename(String(target), String(name)),
  }));

  // Apagar local vai para a LIXEIRA, nunca apaga de vez.
  sftpHandler('local:delete', async ({ paths } = {}) => {
    const list = [];
    for (const p of asList(paths, 200)) list.push(await localFiles.forRemoval(p));
    const ok = await confirmDelete('nesta máquina', list, 'Os itens vão para a Lixeira.');
    if (!ok) {
      return { canceled: true };
    }
    const errors = [];
    for (const p of list) {
      try {
        await shell.trashItem(p);
        transferQueue.emit('log', { time: Date.now(), level: 'info', message: `Enviado para a Lixeira: ${p}` });
      } catch (err) {
        errors.push(`${path.basename(p)}: ${err.message}`);
      }
    }
    return { canceled: false, errors };
  });

  // --- filas ------------------------------------------------------------------
  sftpHandler('queue:upload', async ({ paths, remoteDir } = {}) => {
    const sources = [];
    for (const p of asList(paths)) sources.push(await localFiles.fileForUpload(p));
    return { batch: await transferQueue.enqueueUpload(sources, String(remoteDir)) };
  });

  sftpHandler('queue:download', async ({ paths, localDir } = {}) => {
    const { abs } = await localFiles.resolve(String(localDir));
    const entries = [];
    for (const p of asList(paths)) entries.push(await sftpService.statEntry(p));
    return { batch: await transferQueue.enqueueDownload(entries, abs) };
  });

  handleTrusted('queue:cancel', async (event, id) => transferQueue.cancel(Number(id)));
  handleTrusted('queue:cancel-all', async (event, direction) =>
    transferQueue.cancelAll(direction === 'upload' || direction === 'download' ? direction : null));
  handleTrusted('queue:clear', async (event, direction) =>
    transferQueue.clearFinished(direction === 'upload' || direction === 'download' ? direction : null));
  handleTrusted('queue:list', async () => transferQueue.list());

  // 11. Conexões salvas. A senha nunca atravessa de volta: a listagem traz
  //     `hasPassword` e o Renderer conecta pelo `id` do perfil.
  sftpHandler('profiles:list', async () => ({
    profiles: await profileStore.list(),
    encryption: {
      available: await profileStore.encryptionAvailable(),
      reason: profileStore.encryptionReason(),
    },
  }));

  sftpHandler('profiles:save', async (input) => ({
    profile: await profileStore.save(input || {}),
  }));

  // Apagar passa por confirmação nativa quando há senha guardada: é o único
  // caso em que a pessoa perde algo que não consegue redigitar de cabeça.
  sftpHandler('profiles:delete', async ({ id } = {}) => {
    const profile = await profileStore.get(String(id));
    if (!profile) return { deleted: false };

    if (profile.hasPassword) {
      const { response } = await serialDialog(() => dialog.showMessageBox(mainWindow, {
        type: 'warning',
        buttons: ['Cancelar', 'Apagar'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        title: 'Apagar perfil',
        message: `Apagar o perfil "${displayName(profile.name)}"?`,
        detail: 'A senha guardada para esta conexão será apagada junto.',
      }));
      if (response !== 1) return { deleted: false, canceled: true };
    }

    return { deleted: await profileStore.remove(profile.id) };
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

  // Filas de transferência e log
  transferQueue.on('item', (info) => sendToRenderer('queue:item', info));
  transferQueue.on('log', (entry) => sendToRenderer('queue:log', entry));
  transferQueue.on('cleared', (info) => sendToRenderer('queue:cleared', info));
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
  sftpService = new SftpService();
  sshService = new SshService(
    new KnownHostsStore(path.join(userData, 'known-hosts.json')),
    portForwarder,
    sftpService
  );
  settingsStore = new SettingsStore(path.join(userData, 'settings.json'));
  localFiles = new LocalFiles({ storePath: path.join(userData, 'local-roots.json') });
  profileStore = new ProfileStore({
    storePath: path.join(userData, 'profiles.json'),
    secrets: makeSecrets(),
  });
  transferQueue = new TransferQueue({
    sftp: sftpService,
    localFiles,
    resolveConflict: askConflict,
    confirmBatch,
  });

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
