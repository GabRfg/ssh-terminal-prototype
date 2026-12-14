/**
 * quit-prompt.js - O que perguntar antes de fechar a janela.
 *
 * Três situações, da mais grave para a mais trivial: transferência em
 * andamento (fechar aborta), sessão SSH aberta (fechar derruba) e ocioso
 * (nada se perde). A ordem importa: transferência implica sessão aberta, e
 * quem está transferindo precisa ver o aviso da transferência, não o da
 * sessão.
 *
 * É função pura de propósito. O diálogo em si é do Electron e só roda dentro
 * do app; a decisão de qual texto mostrar é a parte que erra, e essa dá para
 * testar em Node puro.
 */

/**
 * @param {object} estado
 * @param {number} estado.activeTransfers - itens na fila em `queued` ou `running`
 * @param {boolean} estado.isConnected - há sessão SSH ativa
 * @param {string|null} [estado.target] - `usuario@host:porta`, só para o texto
 * @returns {{ kind: string, message: string, detail: string, confirmLabel: string }}
 */
function describeQuit({ activeTransfers = 0, isConnected = false, target = null } = {}) {
  const n = Number.isFinite(activeTransfers) && activeTransfers > 0 ? Math.floor(activeTransfers) : 0;
  const onde = typeof target === 'string' && target.trim() ? ` com ${target.trim()}` : '';

  if (n > 0) {
    return {
      kind: 'transfers',
      message: n === 1
        ? 'Há uma transferência em andamento.'
        : `Há ${n} transferências em andamento.`,
      // Dizer o que acontece, e não só perguntar: o parcial some porque o
      // download grava em `.part` e só renomeia no fim.
      detail: n === 1
        ? 'Fechar agora aborta a transferência. O que já foi baixado é descartado.'
        : 'Fechar agora aborta todas elas. O que já foi baixado é descartado.',
      confirmLabel: 'Fechar e abortar',
    };
  }

  if (isConnected) {
    return {
      kind: 'connected',
      message: `A sessão SSH${onde} ainda está aberta.`,
      detail: 'Fechar encerra a sessão e derruba os túneis abertos.',
      confirmLabel: 'Encerrar e sair',
    };
  }

  return {
    kind: 'idle',
    message: 'Fechar o aplicativo?',
    detail: 'Nenhuma sessão aberta e nenhuma transferência em andamento.',
    confirmLabel: 'Sair',
  };
}

module.exports = { describeQuit };
