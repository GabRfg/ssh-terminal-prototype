/**
 * window-state.js - Lembra o tamanho e a posição da janela entre execuções.
 *
 * Fica fora do `settings-store` de propósito: "Restaurar padrões" nas
 * preferências troca tema e fonte, e não deveria mover a janela de lugar.
 *
 * A parte que erra é a validação contra os monitores, e ela é pura: uma
 * posição gravada com dois monitores vira coordenada fora da tela quando o
 * segundo é desconectado, e a janela abre invisível — sem barra de título
 * para arrastar de volta.
 */
const fsp = require('fs/promises');
const path = require('path');

const DEFAULT_WIDTH = 1000;
const DEFAULT_HEIGHT = 700;
const MIN_WIDTH = 700;
const MIN_HEIGHT = 500;

// Quanto da janela precisa cair dentro de um monitor para a posição ser
// considerada utilizável. O suficiente para a pessoa conseguir agarrar a
// barra de título e arrastar.
const MIN_VISIBLE_WIDTH = 120;
const MIN_VISIBLE_HEIGHT = 40;

function isFiniteInt(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

/**
 * Normaliza o que veio do arquivo. Devolve null se não der para usar.
 * @returns {{x:number,y:number,width:number,height:number}|null}
 */
function sanitizeBounds(raw) {
  if (typeof raw !== 'object' || raw === null) return null;
  if (!['x', 'y', 'width', 'height'].every((k) => isFiniteInt(raw[k]))) return null;

  const width = Math.max(MIN_WIDTH, Math.round(raw.width));
  const height = Math.max(MIN_HEIGHT, Math.round(raw.height));
  if (width > 20000 || height > 20000) return null;

  return { x: Math.round(raw.x), y: Math.round(raw.y), width, height };
}

/** Área de interseção entre dois retângulos. */
function overlap(a, b) {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return { width: Math.max(0, w), height: Math.max(0, h) };
}

/**
 * A posição gravada ainda serve nos monitores de agora?
 *
 * @param {object} saved - bounds lidos do arquivo
 * @param {Array<{x:number,y:number,width:number,height:number}>} workAreas
 *        `screen.getAllDisplays().map((d) => d.workArea)`
 * @returns {object|null} bounds utilizáveis, ou null para deixar o Electron
 *          centralizar no monitor principal
 */
function fitBounds(saved, workAreas) {
  const bounds = sanitizeBounds(saved);
  if (!bounds) return null;
  if (!Array.isArray(workAreas) || workAreas.length === 0) return null;

  const visivel = workAreas.some((area) => {
    // A área do monitor é só um retângulo: não vale aplicar nela os mínimos
    // de janela, basta que os quatro números existam.
    if (typeof area !== 'object' || area === null) return false;
    if (!['x', 'y', 'width', 'height'].every((k) => isFiniteInt(area[k]))) return false;

    const o = overlap(bounds, area);
    return o.width >= MIN_VISIBLE_WIDTH && o.height >= MIN_VISIBLE_HEIGHT;
  });

  return visivel ? bounds : null;
}

class WindowState {
  /** @param {{ storePath: string }} options */
  constructor({ storePath }) {
    this.storePath = storePath;
    this.cache = null;
  }

  /**
   * @param {Array<object>} workAreas - as áreas úteis dos monitores de agora
   * @returns {Promise<{bounds: object|null, maximized: boolean}>}
   */
  async load(workAreas) {
    if (!this.cache) {
      try {
        this.cache = JSON.parse(await fsp.readFile(this.storePath, 'utf-8'));
      } catch (err) {
        if (err.code !== 'ENOENT') {
          console.warn('estado da janela ilegível, usando padrões:', err.message);
        }
        this.cache = {};
      }
    }

    return {
      bounds: fitBounds(this.cache.bounds, workAreas),
      maximized: this.cache.maximized === true,
    };
  }

  /** Chamado ao fechar. Guarda os bounds NORMAIS, não os de janela maximizada. */
  async save({ bounds, maximized }) {
    const clean = sanitizeBounds(bounds);
    if (!clean) return;

    this.cache = { version: 1, bounds: clean, maximized: Boolean(maximized) };
    await fsp.mkdir(path.dirname(this.storePath), { recursive: true });
    const tmp = `${this.storePath}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(this.cache, null, 2), { mode: 0o600 });
    await fsp.rename(tmp, this.storePath);
  }
}

module.exports = {
  WindowState,
  sanitizeBounds,
  fitBounds,
  DEFAULT_WIDTH,
  DEFAULT_HEIGHT,
  MIN_WIDTH,
  MIN_HEIGHT,
};
