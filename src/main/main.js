/**
 * Main Process - Inicialização do ciclo de vida da janela Electron
 * e ponte IPC bidirecional com o serviço de SSH.
 */
const { Menu, app, BrowserWindow, clipboard, ipcMain, dialog, screen, session, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const { SshService } = require('./ssh-service');
const { KnownHostsStore } = require('./known-hosts');
const { SettingsStore, toXtermOptions, THEME_PRESETS } = require('./settings-store');
const { PortForwarder } = require('./port-forwarder');
const { SftpService } = require('./sftp-service');
const { LocalFiles } = require('./local-files');
const { ProfileStore } = require('./profile-store');
const { describeQuit } = require('./quit-prompt');
const { pasteFlow, MAX_PASTE_CHARS } = require('./paste-guard');
const { WindowState, DEFAULT_WIDTH, DEFAULT_HEIGHT, MIN_WIDTH, MIN_HEIGHT } = require('./window-state');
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
/** Vira true depois que o usuário confirma, para não perguntar duas vezes. */
let allowClose = false;
let windowState = null;
let transferQueue = null;

/** Itens da fila que ainda vão se perder se o app fechar agora. */
function activeTransfers() {
  if (!transferQueue) return 0;
  return transferQueue.list().filter((i) => i.status === 'queued' || i.status === 'running').length;
}

/**
 * Pergunta antes de fechar. O texto depende do que está em andamento; quem
 * decide é `describeQuit`, que é pura e testada à parte.
 */
async function confirmClose() {
  const prompt = describeQuit({
    activeTransfers: activeTransfers(),
    isConnected: Boolean(sshService && sshService.isConnected),
    target: sshService ? sshService.target : null,
  });

  const { response } = await serialDialog(() => dialog.showMessageBox(mainWindow, {
    type: prompt.kind === 'idle' ? 'question' : 'warning',
    buttons: ['Cancelar', prompt.confirmLabel],
    defaultId: prompt.kind === 'idle' ? 1 : 0,
    cancelId: 0,
    noLink: true,
    title: 'Fechar',
    message: prompt.message,
    detail: prompt.detail,
  }));

  return response === 1;
}

const BASE_TITLE = 'SSH Terminal';

/**
 * O título diz com quem a sessão está aberta. Com várias janelas no alt-tab,
 * "SSH Terminal" em todas não ajuda ninguém.
 */
function updateTitle() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const alvo = sshService && sshService.isConnected ? sshService.target : null;
  mainWindow.setTitle(alvo ? `${alvo} — ${BASE_TITLE}` : BASE_TITLE);
}

function createWindow({ bounds = null, maximized = false } = {}) {
  mainWindow = new BrowserWindow({
    // `bounds` vem do estado salvo e já passou pela validação contra os
    // monitores de agora; null quer dizer "deixa o Electron centralizar".
    ...(bounds || { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT }),
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    title: BASE_TITLE,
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

  if (maximized) {
    mainWindow.maximize();
  }

  mainWindow.loadFile(INDEX_PATH);

  // Fechar é cancelável; `closed` já não é. O diálogo é assíncrono e o evento
  // é síncrono, daí o preventDefault incondicional e o destroy() depois da
  // resposta: destroy() não dispara 'close' de novo, então não há laço.
  mainWindow.on('close', (event) => {
    if (allowClose) {
      return;
    }
    event.preventDefault();
    confirmClose().then(async (ok) => {
      if (!ok || !mainWindow || mainWindow.isDestroyed()) return;

      // getNormalBounds(), e não getBounds(): com a janela maximizada o
      // segundo devolve o tamanho da tela, e restaurar isso deixaria a
      // janela presa em tela cheia para sempre.
      if (windowState) {
        await windowState
          .save({ bounds: mainWindow.getNormalBounds(), maximized: mainWindow.isMaximized() })
          .catch((err) => console.warn('não foi possível salvar o estado da janela:', err.message));
      }

      allowClose = true;
      mainWindow.destroy();
    });
  });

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
 * Menu mínimo, no lugar do padrão do Electron — que vem em inglês e com
 * Toggle DevTools.
 *
 * Os atalhos de zoom ficam aqui porque um acelerador de menu captura a tecla
 * antes de ela chegar ao xterm, o que evita ter dois caminhos para a mesma
 * ação. Ctrl+C e Ctrl+V ficam DE FORA de propósito: num terminal, Ctrl+C
 * precisa chegar ao processo remoto.
 */
function buildMenu() {
  const enviar = (canal, payload) => () => sendToRenderer(canal, payload);

  const template = [
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    {
      label: 'Sessão',
      submenu: [
        { label: 'Conectar', accelerator: 'CmdOrCtrl+N', click: enviar('menu:connect') },
        { label: 'Desconectar', accelerator: 'CmdOrCtrl+D', click: enviar('menu:disconnect') },
        { type: 'separator' },
        { label: 'Preferências', accelerator: 'CmdOrCtrl+,', click: enviar('menu:options') },
        { type: 'separator' },
        process.platform === 'darwin' ? { role: 'close' } : { role: 'quit', label: 'Sair' },
      ],
    },
    {
      label: 'Editar',
      submenu: [
        // Sem `accelerator`: um atalho de menu vale para a janela inteira e
        // dispararia também com o foco num campo de texto, colando no PTY
        // quem só queria colar no campo de senha. O atalho de verdade é
        // tratado dentro do terminal, onde o foco está certo por definição;
        // aqui o rótulo apenas informa qual é.
        { label: 'Copiar seleção do terminal (Ctrl+Shift+C)', click: enviar('menu:copy') },
        { label: 'Colar no terminal (Ctrl+Shift+V)', click: enviar('menu:paste') },
        { type: 'separator' },
        { label: 'Selecionar tudo no terminal', click: enviar('menu:select-all') },
        { label: 'Limpar terminal', click: enviar('menu:clear') },
      ],
    },
    {
      label: 'Exibir',
      submenu: [
        { label: 'Aumentar fonte', accelerator: 'CmdOrCtrl+Plus', click: enviar('menu:zoom', 1) },
        // O teclado numérico e a tecla de cima mandam códigos diferentes.
        { label: 'Aumentar fonte', accelerator: 'CmdOrCtrl+=', visible: false, click: enviar('menu:zoom', 1) },
        { label: 'Diminuir fonte', accelerator: 'CmdOrCtrl+-', click: enviar('menu:zoom', -1) },
        { label: 'Tamanho padrão', accelerator: 'CmdOrCtrl+0', click: enviar('menu:zoom', 0) },
        { type: 'separator' },
        { role: 'togglefullscreen', label: 'Tela cheia' },
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/**
 * Copia para a área de transferência o que o Renderer selecionou no terminal.
 * O texto é do próprio Renderer (a seleção do xterm), então não há fronteira
 * de confiança a defender aqui — só o limite de tamanho.
 */
function copyFromTerminal(text) {
  if (typeof text !== 'string' || text.length === 0) return { copied: false };
  clipboard.writeText(text.slice(0, MAX_PASTE_CHARS));
  return { copied: true, chars: Math.min(text.length, MAX_PASTE_CHARS) };
}

/**
 * Cola no PTY, perguntando antes quando o texto executa sozinho.
 *
 * O Renderer não manda o texto e não recebe o texto: ele só pede a colagem.
 * Quem lê a área de transferência, confere, pergunta e escreve no stream é
 * este processo — a área de transferência pode ter vindo de um gerenciador
 * de senhas, e não há motivo para ela passar pela janela.
 *
 * A confirmação é nativa pelo mesmo motivo do diálogo de links: ela mostra o
 * que realmente vai ser enviado, não o que o Renderer afirma.
 */
async function pasteIntoTerminal() {
  // `isConnected` é propriedade no SshService, não método.
  if (!sshService || !sshService.isConnected) return { sent: false, reason: 'disconnected' };

  const settings = await settingsStore.load();
  // Fica true se a pessoa marcar "não avisar novamente" no diálogo, para o
  // Renderer atualizar o checkbox das preferências sem um canal novo só
  // para isso.
  let warnDisabled = false;

  const result = await pasteFlow({
    readClipboard: () => clipboard.readText(),
    warn: settings.behavior.warnOnPaste !== false,
    send: (text) => sshService.sendData(text),
    confirm: async (info) => {
      if (info.kind === 'too-large') {
        await dialog.showMessageBox(mainWindow, {
          type: 'warning',
          buttons: ['Entendi'],
          noLink: true,
          title: 'Colagem recusada',
          message: info.message,
          detail: info.detail,
        });
        return false;
      }

      const { response, checkboxChecked } = await dialog.showMessageBox(mainWindow, {
        type: 'warning',
        buttons: ['Cancelar', info.confirmLabel],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        title: 'Confirmar colagem',
        message: info.message,
        detail: info.detail,
        checkboxLabel: 'Não avisar novamente',
        checkboxChecked: false,
      });

      // Desligar o aviso é preferência, e fica gravada como qualquer outra.
      // Sem a válvula de escape, quem cola bloco grande o dia inteiro
      // desativa o app mentalmente e passa a clicar sem ler — o oposto do
      // objetivo. Gravar só depois da resposta: marcar o checkbox e cancelar
      // é uma combinação legítima ("não quero isto agora, nem no futuro").
      if (checkboxChecked) {
        await settingsStore.save({
          ...settings,
          behavior: { ...settings.behavior, warnOnPaste: false },
        });
        warnDisabled = true;
      }

      return response === 1;
    },
  });

  return { ...result, warnDisabled };
}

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

  // 6. Área de transferência do terminal.
  //
  //    Ctrl+Shift+C e Ctrl+Shift+V, e não Ctrl+C/Ctrl+V: num terminal essas
  //    duas pertencem ao processo remoto (Ctrl+C interrompe o comando).
  //    Por isso o menu também não as registra como atalho.
  handleTrusted('terminal:copy', async (event, text) => copyFromTerminal(text));
  handleTrusted('terminal:paste', async () => pasteIntoTerminal());

  // Menu de contexto do terminal, montado nativamente para que "Colar" passe
  // exatamente pelo mesmo caminho do atalho, com a mesma confirmação.
  onTrusted('terminal:context-menu', (event, payload) => {
    const selection = payload && typeof payload.selection === 'string' ? payload.selection : '';
    const conectado = Boolean(sshService && sshService.isConnected);

    Menu.buildFromTemplate([
      {
        label: 'Copiar',
        enabled: selection.length > 0,
        click: () => copyFromTerminal(selection),
      },
      {
        label: 'Colar',
        enabled: conectado,
        click: () => { pasteIntoTerminal(); },
      },
      { type: 'separator' },
      { label: 'Selecionar tudo', click: () => sendToRenderer('menu:select-all') },
      { label: 'Limpar terminal', click: () => sendToRenderer('menu:clear') },
    ]).popup({ window: mainWindow });
  });

  // 7. Identidades registradas: listar e remover.
  //
  //    Remover é o que o alerta de chave trocada manda fazer, e o painel de
  //    preferências lista o que está registrado. O store já tinha `list()`
  //    desde o início e nada o chamava.
  handleTrusted('ssh:forget-host', async (event, { host, port }) => {
    return sshService.forgetHost(host, port);
  });

  sftpHandler('ssh:known-hosts', async () => ({ hosts: await sshService.knownHosts.list() }));

  // Pelo identificador já normalizado (`host:porta`), que é o que a lista
  // devolve e o que o alerta de chave trocada mostra.
  sftpHandler('ssh:forget-host-id', async ({ hostId } = {}) => ({
    forgotten: await sshService.knownHosts.remove(String(hostId)),
  }));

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
  //    Declaração de função, e não `const`: assim ela é içada para o topo do
  //    escopo e um handler registrado acima desta linha continua funcionando.
  //    Como `const`, isso era um ReferenceError só em tempo de execução.
  function sftpHandler(channel, fn) {
    return handleTrusted(channel, async (event, ...args) => {
      try {
        return { ok: true, ...(await fn(...args)) };
      } catch (err) {
        return { ok: false, error: err.message, code: err.code };
      }
    });
  }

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

  // 11. Conexões salvas: nome, host, porta e usuário. A senha nunca é
  //     gravada, então não há segredo a proteger nem a confirmar ao apagar.
  sftpHandler('profiles:list', async () => ({ profiles: await profileStore.list() }));

  sftpHandler('profiles:save', async (input) => ({
    profile: await profileStore.save(input || {}),
  }));

  sftpHandler('profiles:delete', async ({ id } = {}) => ({
    deleted: await profileStore.remove(String(id)),
  }));

  // Relé de eventos do SshService -> Renderer (via webContents)
  sshService.on('data', (data) => sendToRenderer('ssh:incoming-data', data));
  sshService.on('status', (info) => {
    sendToRenderer('ssh:status-change', info);
    updateTitle();
  });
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

app.whenReady().then(async () => {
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
  profileStore = new ProfileStore({ storePath: path.join(userData, 'profiles.json') });
  transferQueue = new TransferQueue({
    sftp: sftpService,
    localFiles,
    resolveConflict: askConflict,
    confirmBatch,
  });

  windowState = new WindowState({ storePath: path.join(userData, 'window-state.json') });

  setupIpcBridge();
  buildMenu();
  createWindow(await windowState.load(screen.getAllDisplays().map((d) => d.workArea)));

  app.on('activate', async () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow(await windowState.load(screen.getAllDisplays().map((d) => d.workArea)));
    }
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
