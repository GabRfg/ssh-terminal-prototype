/**
 * paste-guard.js — decide se uma colagem precisa de confirmação.
 *
 * O problema: a pessoa copia um comando de um site, o texto carrega um `\n`
 * no fim, e o shell executa antes de ela ler. Não é falha do Electron nem do
 * ssh2 — é o terminal fazendo exatamente o que foi mandado. iTerm2 e Windows
 * Terminal avisam há anos; aqui é a mesma ideia.
 *
 * Sem dependência do Electron, de propósito: a decisão é função pura e o fluxo
 * recebe por injeção quem lê a área de transferência, quem pergunta e quem
 * envia. Assim os dois são testáveis em Node puro.
 *
 * O conteúdo da área de transferência NUNCA passa pelo Renderer: ele só pede
 * a colagem, e o processo principal lê, confere, pergunta e escreve no PTY.
 * A área de transferência pode ter vindo de um gerenciador de senhas.
 */
const { displayName } = require('./file-names');

/**
 * Controles que o terminal interpreta em vez de exibir. `\t`, `\n` e `\r`
 * ficam de fora: os dois últimos são tratados à parte (são o caso principal)
 * e o tab é inofensivo e comum em texto colado.
 *
 * O `file-names.js` tem listas parecidas para nomes de arquivo; são regras
 * diferentes para problemas diferentes, então vivem separadas de propósito.
 */
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
/** Inversão de direção: faz `rm -rf /` aparecer como outra coisa. */
const BIDI = /[‎‏‪-‮⁦-⁩]/;
const NEWLINE = /\r\n|\r|\n/;

/** Acima disso a colagem é recusada: um PTY não é lugar para megabytes. */
const MAX_PASTE_CHARS = 1024 * 1024;

const MAX_PREVIEW_LINES = 12;
const MAX_PREVIEW_CHARS = 2000;

/**
 * Monta o texto que vai para o diálogo. Cada linha passa pelo `displayName`,
 * então um caractere de controle aparece como ⟨U+202E⟩ em vez de agir sobre
 * o que está em volta — um aviso que pode ser enganado visualmente é pior que
 * nenhum aviso, porque a pessoa confia nele.
 */
function buildPreview(lines) {
  const shown = lines.slice(0, MAX_PREVIEW_LINES).map((line) => displayName(line));
  let preview = shown.join('\n');
  let truncated = lines.length > MAX_PREVIEW_LINES;

  if (preview.length > MAX_PREVIEW_CHARS) {
    preview = preview.slice(0, MAX_PREVIEW_CHARS);
    truncated = true;
  }
  return { preview, truncated };
}

/**
 * Classifica uma colagem.
 *
 * @returns {{kind: 'empty'|'safe'|'risky'|'too-large', lines: number,
 *   totalLines: number, reasons: string[], preview: string,
 *   truncated: boolean, message?: string, detail?: string,
 *   confirmLabel?: string}}
 */
function describePaste(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return { kind: 'empty', lines: 0, totalLines: 0, reasons: [], preview: '', truncated: false };
  }

  const all = text.split(NEWLINE);
  const commands = all.filter((line) => line.trim() !== '').length;
  const base = {
    lines: commands,
    totalLines: all.length,
    ...buildPreview(all),
  };

  if (text.length > MAX_PASTE_CHARS) {
    return {
      ...base,
      kind: 'too-large',
      reasons: ['too-large'],
      message: 'Colagem grande demais',
      detail:
        `O texto tem ${text.length.toLocaleString('pt-BR')} caracteres, acima do limite de ` +
        `${MAX_PASTE_CHARS.toLocaleString('pt-BR')}. Para enviar um arquivo, use a aba Arquivos.`,
    };
  }

  const reasons = [];
  const hasNewline = NEWLINE.test(text);
  const endsWithNewline = /(\r\n|\r|\n)$/.test(text);

  // Uma quebra no fim e um comando só é o caso clássico: o comando executa
  // sozinho. Mais de um comando é pior, porque a pessoa lê o primeiro.
  if (hasNewline && commands > 1) reasons.push('multiline');
  else if (endsWithNewline) reasons.push('trailing');
  else if (hasNewline) reasons.push('multiline');

  if (CONTROL.test(text)) reasons.push('control');
  if (BIDI.test(text)) reasons.push('bidi');

  if (reasons.length === 0) {
    return { ...base, kind: 'safe', reasons: [] };
  }

  const porque = [];
  if (reasons.includes('multiline')) {
    porque.push(
      `São ${commands} ${commands === 1 ? 'linha' : 'linhas'} de comando: cada quebra de linha ` +
      'equivale a apertar Enter, então todas serão executadas em sequência.'
    );
  } else if (reasons.includes('trailing')) {
    porque.push(
      'O texto termina com uma quebra de linha, ou seja, o comando será executado ' +
      'imediatamente, sem você poder revisar.'
    );
  }
  if (reasons.includes('control')) {
    porque.push(
      'Há caracteres de controle ou sequências de escape, que o terminal interpreta ' +
      'em vez de exibir.'
    );
  }
  if (reasons.includes('bidi')) {
    porque.push(
      'Há caracteres de inversão de direção, que fazem o texto aparecer na tela ' +
      'diferente do que será enviado.'
    );
  }

  return {
    ...base,
    kind: 'risky',
    reasons,
    message: reasons.includes('multiline')
      ? `Colar e executar ${commands} comandos?`
      : 'Colar e executar este comando?',
    detail: `${porque.join(' ')}\n\nO que será enviado:\n\n${base.preview}${
      base.truncated ? `\n\n[...] ${base.totalLines} linhas no total.` : ''
    }`,
    confirmLabel: 'Colar e executar',
  };
}

/**
 * O fluxo de uma colagem, com tudo que toca o mundo recebido por injeção.
 *
 * @param {object} io
 * @param {() => string|Promise<string>} io.readClipboard
 * @param {boolean} io.warn  preferência: avisar antes de colagem arriscada
 * @param {(info) => boolean|Promise<boolean>} io.confirm
 * @param {(text: string) => void|Promise<void>} io.send
 * @returns {Promise<{sent: boolean, reason: string, info: object}>}
 */
async function pasteFlow({ readClipboard, warn, confirm, send }) {
  const text = await readClipboard();
  const info = describePaste(text);

  if (info.kind === 'empty') return { sent: false, reason: 'empty', info };

  // Grande demais é recusa, não pergunta: não há resposta que torne isso boa
  // ideia, e perguntar sugeriria que há.
  if (info.kind === 'too-large') {
    await confirm(info);
    return { sent: false, reason: 'too-large', info };
  }

  if (info.kind === 'risky') {
    if (!warn) {
      await send(text);
      return { sent: true, reason: 'warning-disabled', info };
    }
    const accepted = await confirm(info);
    if (!accepted) return { sent: false, reason: 'cancelled', info };
    await send(text);
    return { sent: true, reason: 'confirmed', info };
  }

  await send(text);
  return { sent: true, reason: 'safe', info };
}

module.exports = {
  describePaste,
  pasteFlow,
  MAX_PASTE_CHARS,
  MAX_PREVIEW_LINES,
};
