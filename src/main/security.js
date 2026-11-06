/**
 * security.js - Endurecimento da janela e da ponte IPC.
 *
 * O preload expõe window.terminalAPI a QUALQUER documento carregado na janela.
 * contextIsolation, sandbox e CSP protegem o código do index.html, mas não
 * impedem que OUTRO documento ocupe a janela — e esse documento herdaria a
 * ponte inteira: digitar na sessão SSH, abrir túneis, aceitar chaves de host.
 *
 * Por isso a regra aqui é que a janela só mostra o index.html do app:
 *   - nenhuma navegação (inclui arrastar um arquivo para a janela)
 *   - nenhuma janela nova (window.open, links com target)
 *   - nenhuma permissão do navegador (câmera, microfone, notificação...)
 *   - IPC só é aceito vindo do frame principal com a URL do app
 *
 * Corresponde aos itens 5, 13, 14 e 17 do checklist de segurança do Electron.
 * Sem dependência do Electron nas funções puras, para testá-las em Node.
 */
const { pathToFileURL } = require('url');

/** URL canônica do index.html, no mesmo formato que o Electron reporta. */
function appUrlFor(indexPath) {
  return pathToFileURL(indexPath).href;
}

/**
 * Compara ignorando #fragmento e ?query, que não mudam o documento.
 *
 * No Windows o sistema de arquivos não diferencia maiúsculas, e a letra do
 * drive pode chegar como C: ou c: dependendo de quem montou o caminho.
 */
function sameDocument(url, appUrl, platform = process.platform) {
  if (typeof url !== 'string' || typeof appUrl !== 'string') {
    return false;
  }
  try {
    const u = new URL(url);
    if (u.protocol !== 'file:') {
      return false;
    }
    u.hash = '';
    u.search = '';
    const expected = new URL(appUrl).href;
    return platform === 'win32'
      ? u.href.toLowerCase() === expected.toLowerCase()
      : u.href === expected;
  } catch (_) {
    return false;
  }
}

/**
 * A mensagem IPC veio do index.html do app, no frame principal?
 *
 * senderFrame é null quando o frame já foi destruído ou navegou para longe —
 * nesse caso a mensagem é recusada também.
 */
function isTrustedSender(event, appUrl) {
  const frame = event && event.senderFrame;
  if (!frame) {
    return false;
  }
  if (frame.parent) {
    return false;
  }
  return sameDocument(frame.url, appUrl);
}

const EXTERNAL_PROTOCOLS = new Set(['https:', 'http:']);
const MAX_URL_LENGTH = 2048;

/**
 * Valida um link que vai ser aberto no navegador do sistema.
 *
 * Só http(s): `file:`, `javascript:`, `smb:` e protocolos registrados por
 * outros programas podem executar coisas na máquina. Credenciais na URL são
 * recusadas porque são o truque clássico de disfarce:
 * https://banco.com.br@site-malicioso.com abre site-malicioso.com.
 *
 * @returns {URL|null}
 */
function parseExternalUrl(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_URL_LENGTH) {
    return null;
  }

  let url;
  try {
    url = new URL(raw);
  } catch (_) {
    return null;
  }

  if (!EXTERNAL_PROTOCOLS.has(url.protocol)) {
    return null;
  }
  if (url.username || url.password) {
    return null;
  }
  return url;
}

/**
 * Aplica as restrições a um webContents. Chamado para TODO webContents criado
 * (app.on('web-contents-created')), não só para a janela principal.
 *
 * @param {Electron.WebContents} contents
 * @param {{ appUrl: string, onBlocked?: (kind: string, url: string) => void }} options
 */
function hardenWebContents(contents, { appUrl, onBlocked = () => {} }) {
  // Navegação iniciada pela página: links, location.href, formulários e
  // arquivos arrastados para a janela. A carga inicial (loadFile) não passa
  // por aqui.
  const blockNavigation = (event, legacyUrl) => {
    const url = event.url || legacyUrl;
    if (!sameDocument(url, appUrl)) {
      event.preventDefault();
      onBlocked('navegação', url);
    }
  };
  contents.on('will-navigate', blockNavigation);
  contents.on('will-redirect', blockNavigation);

  // Nenhuma janela nova. Links externos têm um caminho próprio, validado,
  // que abre o navegador do sistema (ver main.js, 'shell:open-link').
  contents.setWindowOpenHandler(({ url }) => {
    onBlocked('janela nova', url);
    return { action: 'deny' };
  });

  // <webview> já vem desabilitado; isto garante que continue assim.
  contents.on('will-attach-webview', (event) => {
    event.preventDefault();
    onBlocked('webview', '');
  });
}

/** Nega todo pedido de permissão do navegador. Um terminal não usa nenhuma. */
function denyAllPermissions(session, onBlocked = () => {}) {
  session.setPermissionRequestHandler((_contents, permission, callback) => {
    onBlocked('permissão', permission);
    callback(false);
  });
}

module.exports = {
  appUrlFor,
  sameDocument,
  isTrustedSender,
  parseExternalUrl,
  hardenWebContents,
  denyAllPermissions,
};
