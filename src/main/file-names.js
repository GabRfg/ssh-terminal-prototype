/**
 * file-names.js - Quando um nome pode virar arquivo NESTA máquina.
 *
 * No painel duplo, um download grava direto na pasta local aberta, com o nome
 * que o servidor informou — sem diálogo de salvar no meio. Esse nome é
 * entrada hostil: um servidor invadido pode devolver `../../Startup/x.bat`,
 * `CON` ou `fatura‮fdp.exe`. Mesma classe de bug do CVE-2019-6111 (scp).
 *
 * As regras são as do Windows, aplicadas em qualquer SO: o app é usado no
 * Windows, e um nome que passa aqui funciona em todos.
 *
 * Funções puras, sem Electron e sem disco.
 */
const path = require('path');

const MAX_NAME_LENGTH = 255;

// Dispositivos do Windows. Valem com qualquer extensão (`nul.txt`) e sem
// diferenciar maiúsculas. COM¹, COM² e COM³ (sobrescritos) também.
const RESERVED = new Set([
  'CON', 'PRN', 'AUX', 'NUL', 'CONIN$', 'CONOUT$',
  ...Array.from({ length: 10 }, (_, i) => `COM${i}`),
  ...Array.from({ length: 10 }, (_, i) => `LPT${i}`),
  'COM¹', 'COM²', 'COM³', 'LPT¹', 'LPT²', 'LPT³',
]);

const SEPARATORS = /[\\/]/;
// ':' também cria streams alternativos do NTFS (`foto.jpg:oculto.exe`).
const WINDOWS_FORBIDDEN = /[<>:"|?*]/;
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/;
const CONTROL_GLOBAL = /[\u0000-\u001F\u007F-\u009F]/g;
// Controles de direção do texto: U+202E faz "fatura‮fdp.exe" aparecer
// como "faturaexe.pdf".
const BIDI = /[؜‎‏‪-‮⁦-⁩]/;
const BIDI_GLOBAL = /[؜‎‏‪-‮⁦-⁩]/g;

/**
 * O nome pode ser gravado nesta máquina?
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
function checkLocalName(name) {
  const fail = (reason) => ({ ok: false, reason });

  if (typeof name !== 'string' || name.length === 0) return fail('nome vazio');
  if (name.length > MAX_NAME_LENGTH) return fail(`nome com mais de ${MAX_NAME_LENGTH} caracteres`);
  if (name === '.' || name === '..') return fail('"." e ".." não são nomes de arquivo');
  if (SEPARATORS.test(name)) return fail('contém separador de caminho (/ ou \\)');
  if (CONTROL.test(name)) return fail('contém caractere de controle');
  if (BIDI.test(name)) return fail('contém caractere que inverte a direção do texto (nome enganoso)');
  if (WINDOWS_FORBIDDEN.test(name)) return fail('contém caractere proibido no Windows (< > : " | ? *)');
  if (/[. ]$/.test(name)) return fail('termina com ponto ou espaço (o Windows removeria em silêncio)');

  // Vale o trecho antes do PRIMEIRO ponto: `nul.tar.gz` também é NUL.
  const base = name.split('.')[0].trimEnd().toUpperCase();
  if (RESERVED.has(base)) return fail(`"${base}" é um nome reservado do Windows`);

  return { ok: true };
}

/**
 * Versão segura para exibir: controles e caracteres de direção aparecem
 * como ⟨U+202E⟩ em vez de agir sobre o texto ao redor.
 */
function displayName(name) {
  if (typeof name !== 'string') return String(name);
  const visible = (ch) => `⟨U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}⟩`;
  return name.replace(CONTROL_GLOBAL, visible).replace(BIDI_GLOBAL, visible);
}

/** `target` está dentro de `base` (e não é a própria base)? */
function isWithin(base, target, platform = process.platform) {
  const api = platform === 'win32' ? path.win32 : path.posix;
  const root = api.resolve(base);
  const full = api.resolve(target);
  const rootSep = root.endsWith(api.sep) ? root : root + api.sep;
  return platform === 'win32'
    ? full.toLowerCase().startsWith(rootSep.toLowerCase())
    : full.startsWith(rootSep);
}

/** Igual a `base` ou dentro dela. */
function isSameOrWithin(base, target, platform = process.platform) {
  const api = platform === 'win32' ? path.win32 : path.posix;
  const a = api.resolve(base);
  const b = api.resolve(target);
  const same = platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  return same || isWithin(base, target, platform);
}

/** `relatorio.pdf` -> `relatorio (1).pdf`, como o Windows faz. */
function nextFreeName(name, isTaken) {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let i = 1; i < 10000; i++) {
    const candidate = `${stem} (${i})${ext}`;
    if (!isTaken(candidate)) return candidate;
  }
  throw new Error(`Nenhum nome livre para ${name}.`);
}

module.exports = {
  checkLocalName,
  displayName,
  isWithin,
  isSameOrWithin,
  nextFreeName,
  MAX_NAME_LENGTH,
};
