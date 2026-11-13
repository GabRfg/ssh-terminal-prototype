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

  // Arquivos (SFTP). Só caminhos REMOTOS passam por aqui; o destino de um
  // download e a origem de um envio são escolhidos em diálogos nativos do
  // processo principal. Toda resposta é { ok, ... } ou { ok: false, error }.
  sftpList: (dir) => ipcRenderer.invoke('sftp:list', dir === null || dir === undefined ? null : String(dir)),
  sftpMkdir: (dir, name) => ipcRenderer.invoke('sftp:mkdir', { dir: String(dir), name: String(name) }),
  sftpRename: (path, name) => ipcRenderer.invoke('sftp:rename', { path: String(path), name: String(name) }),
  sftpDelete: (path) => ipcRenderer.invoke('sftp:delete', { path: String(path) }),
  sftpDownload: (path) => ipcRenderer.invoke('sftp:download', { path: String(path) }),
  sftpUpload: (dir) => ipcRenderer.invoke('sftp:upload', { dir: String(dir) }),
  sftpCancel: (id) => ipcRenderer.invoke('sftp:cancel', id),

  // Link clicado no terminal. O processo principal valida o protocolo, pede
  // confirmação nativa e abre no navegador do sistema — nunca numa janela do app.
  openLink: (url) => ipcRenderer.invoke('shell:open-link', String(url)),

  // Listeners de eventos vindos do Main
  onIncomingData: (callback) => subscribe('ssh:incoming-data', callback),
  onStatusChange: (callback) => subscribe('ssh:status-change', callback),
  onError: (callback) => subscribe('ssh:error', callback),
  onHostKeyPrompt: (callback) => subscribe('ssh:host-key-prompt', callback),
  onHostKeyChanged: (callback) => subscribe('ssh:host-key-changed', callback),
  onTunnelOpened: (callback) => subscribe('tunnel:opened', callback),
  onTunnelUpdate: (callback) => subscribe('tunnel:update', callback),
  onTunnelError: (callback) => subscribe('tunnel:error', callback),
  onTunnelClosed: (callback) => subscribe('tunnel:closed', callback),
  onSftpTransfer: (callback) => subscribe('sftp:transfer', callback),
});
