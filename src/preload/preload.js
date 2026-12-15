/**
 * Preload Script - Ponte segura de IPC usando contextBridge.
 * Expõe apenas métodos e eventos estritamente necessários para o Renderer,
 * sem vazar módulos de sistema Node.js.
 */
const { contextBridge, ipcRenderer } = require('electron');

/**
 * Registra um listener e devolve a função de remoção, para evitar vazamento
 * de handlers acumulados no ipcRenderer.
 */
function subscribe(channel, callback) {
  const subscription = (event, payload) => callback(payload);
  ipcRenderer.on(channel, subscription);
  return () => ipcRenderer.removeListener(channel, subscription);
}

contextBridge.exposeInMainWorld('terminalAPI', {
  // Comandos enviados do Renderer para o Main
  connect: (config) => ipcRenderer.send('ssh:connect', config),
  sendData: (data) => ipcRenderer.send('ssh:data', data),
  resize: (cols, rows) => ipcRenderer.send('ssh:resize', { cols, rows }),
  disconnect: () => ipcRenderer.send('ssh:disconnect'),

  // Área de transferência do terminal. O texto de uma colagem nunca passa
  // por aqui: `pasteIntoTerminal` só pede, e o processo principal lê a área
  // de transferência, confirma e escreve direto no PTY.
  copySelection: (text) => ipcRenderer.invoke('terminal:copy', text),
  pasteIntoTerminal: () => ipcRenderer.invoke('terminal:paste'),
  showTerminalMenu: (selection) => ipcRenderer.send('terminal:context-menu', { selection }),

  // Resposta do usuário ao prompt de chave de host desconhecida
  respondHostKey: (accepted) => ipcRenderer.send('ssh:host-key-response', accepted),

  // Remove uma identidade registrada (reinstalação legítima do servidor)
  forgetHost: (host, port) => ipcRenderer.invoke('ssh:forget-host', { host, port }),

  // Preferências do terminal. Cada chamada devolve { settings, xterm } — as
  // preferências normalizadas pelo processo principal e as opções já no
  // formato do xterm.js.
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (settings) => ipcRenderer.invoke('settings:save', settings),
  resetSettings: () => ipcRenderer.invoke('settings:reset'),

  // Túneis (port forwarding local). startTunnel devolve { ok, tunnel } ou
  // { ok: false, error }. Não há como escolher o endereço de escuta daqui.
  startTunnel: (rule) => ipcRenderer.invoke('tunnel:start', {
    localPort: rule.localPort,
    remoteHost: rule.remoteHost,
    remotePort: rule.remotePort,
  }),
  stopTunnel: (id) => ipcRenderer.invoke('tunnel:stop', id),
  listTunnels: () => ipcRenderer.invoke('tunnel:list'),

  // Arquivos (SFTP), painel duplo. Toda resposta é { ok, ... } ou
  // { ok: false, error }. Caminhos locais são conferidos no processo
  // principal: só valem dentro de pastas que o usuário autorizou num diálogo
  // nativo, e nenhum método daqui autoriza pasta sem esse diálogo.
  sftpList: (dir) => ipcRenderer.invoke('sftp:list', dir === null || dir === undefined ? null : String(dir)),
  sftpMkdir: (dir, name) => ipcRenderer.invoke('sftp:mkdir', { dir: String(dir), name: String(name) }),
  sftpRename: (path, name) => ipcRenderer.invoke('sftp:rename', { path: String(path), name: String(name) }),
  sftpDelete: (paths) => ipcRenderer.invoke('sftp:delete', { paths: [].concat(paths).map(String) }),
  sftpDownloadAs: (path) => ipcRenderer.invoke('sftp:download-as', { path: String(path) }),
  sftpUploadFrom: (dir) => ipcRenderer.invoke('sftp:upload-from', { dir: String(dir) }),

  localRoots: () => ipcRenderer.invoke('local:roots'),
  localAddRoot: () => ipcRenderer.invoke('local:add-root'),
  localRemoveRoot: (path) => ipcRenderer.invoke('local:remove-root', { path: String(path) }),
  localList: (dir) => ipcRenderer.invoke('local:list', String(dir)),
  localMkdir: (dir, name) => ipcRenderer.invoke('local:mkdir', { dir: String(dir), name: String(name) }),
  localRename: (path, name) => ipcRenderer.invoke('local:rename', { path: String(path), name: String(name) }),
  localDelete: (paths) => ipcRenderer.invoke('local:delete', { paths: [].concat(paths).map(String) }),

  queueUpload: (paths, remoteDir) => ipcRenderer.invoke('queue:upload', { paths: [].concat(paths).map(String), remoteDir: String(remoteDir) }),
  queueDownload: (paths, localDir) => ipcRenderer.invoke('queue:download', { paths: [].concat(paths).map(String), localDir: String(localDir) }),
  queueCancel: (id) => ipcRenderer.invoke('queue:cancel', Number(id)),
  queueCancelAll: (direction) => ipcRenderer.invoke('queue:cancel-all', String(direction)),
  queueClear: (direction) => ipcRenderer.invoke('queue:clear', String(direction)),
  queueList: () => ipcRenderer.invoke('queue:list'),

  // Identidades de host registradas: listar e esquecer. Esquecer é o que o
  // alerta de chave trocada manda fazer, e até agora não tinha interface.
  knownHosts: () => ipcRenderer.invoke('ssh:known-hosts'),
  forgetHostId: (hostId) => ipcRenderer.invoke('ssh:forget-host-id', { hostId: String(hostId) }),

  // Conexões salvas: nome, host, porta e usuário. A senha não é gravada,
  // então não há nada aqui que a transporte em nenhuma direção.
  listProfiles: () => ipcRenderer.invoke('profiles:list'),
  saveProfile: (p) => ipcRenderer.invoke('profiles:save', {
    id: p.id === undefined || p.id === null ? undefined : String(p.id),
    name: String(p.name === undefined ? '' : p.name),
    host: String(p.host === undefined ? '' : p.host),
    port: p.port,
    username: String(p.username === undefined ? '' : p.username),
  }),
  deleteProfile: (id) => ipcRenderer.invoke('profiles:delete', { id: String(id) }),

  // Link clicado no terminal. O processo principal valida o protocolo, pede
  // confirmação nativa e abre no navegador do sistema — nunca numa janela do app.
  openLink: (url) => ipcRenderer.invoke('shell:open-link', String(url)),

  // Listeners de eventos vindos do Main
  onIncomingData: (callback) => subscribe('ssh:incoming-data', callback),
  onStatusChange: (callback) => subscribe('ssh:status-change', callback),
  onError: (callback) => subscribe('ssh:error', callback),
  onHostKeyPrompt: (callback) => subscribe('ssh:host-key-prompt', callback),
  onHostKeyChanged: (callback) => subscribe('ssh:host-key-changed', callback),

  // Itens do menu da aplicação, que roda no processo principal.
  onMenuConnect: (callback) => subscribe('menu:connect', callback),
  onMenuDisconnect: (callback) => subscribe('menu:disconnect', callback),
  onMenuOptions: (callback) => subscribe('menu:options', callback),
  onMenuZoom: (callback) => subscribe('menu:zoom', callback),
  onMenuCopy: (callback) => subscribe('menu:copy', callback),
  onMenuPaste: (callback) => subscribe('menu:paste', callback),
  onMenuSelectAll: (callback) => subscribe('menu:select-all', callback),
  onMenuClear: (callback) => subscribe('menu:clear', callback),
  onTunnelOpened: (callback) => subscribe('tunnel:opened', callback),
  onTunnelUpdate: (callback) => subscribe('tunnel:update', callback),
  onTunnelError: (callback) => subscribe('tunnel:error', callback),
  onTunnelClosed: (callback) => subscribe('tunnel:closed', callback),
  onQueueItem: (callback) => subscribe('queue:item', callback),
  onQueueLog: (callback) => subscribe('queue:log', callback),
  onQueueCleared: (callback) => subscribe('queue:cleared', callback),
});
