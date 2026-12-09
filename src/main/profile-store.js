/**
 * profile-store.js - Conexões salvas: nome, host, porta e usuário.
 *
 * A senha NÃO é guardada, por decisão. Não há cifra aqui, nem campo para
 * segredo, nem caminho que leve um a disco — é a única forma de garantia que
 * não depende de configuração, de chaveiro do sistema ou de quem está
 * logado na máquina. Um perfil é um atalho de digitação; a senha é digitada
 * a cada conexão.
 *
 * Em consequência, o objeto gravado é montado do zero a partir dos campos
 * validados: se um dia alguém passar `password` junto, ele é descartado em
 * vez de persistido por engano.
 */
const crypto = require('crypto');
const fsp = require('fs/promises');
const path = require('path');

const MAX_PROFILES = 50;
const MAX_NAME_LENGTH = 60;
const MAX_HOST_LENGTH = 253;
const MAX_USERNAME_LENGTH = 64;
const MAX_PORT = 65535;

// Mesmo padrão do port-forwarder: hostname, IPv4 ou IPv6 sem colchetes.
const HOST_PATTERN = /^[A-Za-z0-9.\-:]+$/;
// Nome de usuário de SSH é livre, mas não tem espaço, controle nem barra.
const USERNAME_PATTERN = /^[^\s\0/\\]+$/;
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/;

function fail(message, code) {
  const err = new Error(message);
  err.code = code;
  err.expected = true;
  return err;
}

/** Aceita número ou string só de dígitos; devolve inteiro ou NaN. */
function toPort(value) {
  if (typeof value === 'number') return Number.isInteger(value) ? value : NaN;
  if (typeof value === 'string' && /^\d{1,5}$/.test(value.trim())) {
    return parseInt(value.trim(), 10);
  }
  return NaN;
}

/**
 * Valida e normaliza o que veio do Renderer.
 *
 * A saída tem exatamente quatro campos. Qualquer outro que chegue junto —
 * `password`, `secret`, o que for — fica de fora porque o objeto é montado
 * do zero, não copiado.
 */
function validate(input) {
  if (typeof input !== 'object' || input === null) {
    throw fail('Perfil inválido.', 'INVALID');
  }

  const host = typeof input.host === 'string' ? input.host.trim() : '';
  if (!host) throw fail('Informe o host.', 'INVALID_HOST');
  if (host.length > MAX_HOST_LENGTH || !HOST_PATTERN.test(host)) {
    throw fail('Host inválido. Use um hostname, IPv4 ou IPv6.', 'INVALID_HOST');
  }

  const port = toPort(input.port);
  if (!(port >= 1 && port <= MAX_PORT)) {
    throw fail(`A porta deve ser um número entre 1 e ${MAX_PORT}.`, 'INVALID_PORT');
  }

  const username = typeof input.username === 'string' ? input.username.trim() : '';
  if (!username) throw fail('Informe o usuário.', 'INVALID_USERNAME');
  if (username.length > MAX_USERNAME_LENGTH || !USERNAME_PATTERN.test(username)) {
    throw fail('Usuário inválido.', 'INVALID_USERNAME');
  }

  // Sem nome, usa `usuario@host` — é o que a pessoa reconheceria na lista.
  let name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name) name = `${username}@${host}`;
  if (name.length > MAX_NAME_LENGTH) name = name.slice(0, MAX_NAME_LENGTH);
  if (CONTROL.test(name)) {
    throw fail('O nome do perfil tem caractere de controle.', 'INVALID_NAME');
  }

  return { name, host, port, username };
}

class ProfileStore {
  /** @param {{ storePath: string }} options - JSON com os perfis */
  constructor({ storePath }) {
    this.storePath = storePath;
    /** @type {Array<object>|null} */
    this.cache = null;
  }

  async _load() {
    if (this.cache) return this.cache;

    try {
      const raw = JSON.parse(await fsp.readFile(this.storePath, 'utf-8'));
      const list = Array.isArray(raw.profiles) ? raw.profiles : [];
      this.cache = list.slice(0, MAX_PROFILES).map((p) => this._sanitizeStored(p)).filter(Boolean);
    } catch (err) {
      // Arquivo ausente na primeira execução é esperado. JSON corrompido não
      // pode impedir o app de abrir: parte vazio, como o known-hosts faz.
      if (err.code !== 'ENOENT') {
        console.warn('perfis ilegíveis, iniciando vazio:', err.message);
      }
      this.cache = [];
    }
    return this.cache;
  }

  /**
   * Revalida uma entrada do disco e descarta o que não fizer sentido.
   *
   * Também é o que limpa um `profiles.json` de uma versão anterior que
   * guardava senha: o campo não é copiado para o objeto novo, então some na
   * primeira gravação.
   */
  _sanitizeStored(p) {
    try {
      const clean = validate(p);
      return {
        id: typeof p.id === 'string' && p.id.length <= 64 ? p.id : crypto.randomUUID(),
        ...clean,
      };
    } catch (_) {
      // Perfil editado à mão com host inválido some em vez de derrubar a lista.
      return null;
    }
  }

  async _save() {
    await fsp.mkdir(path.dirname(this.storePath), { recursive: true });
    const body = JSON.stringify({ version: 2, profiles: this.cache }, null, 2);

    // Gravação atômica e 0600, como os outros stores.
    const tmp = `${this.storePath}.tmp`;
    await fsp.writeFile(tmp, body, { mode: 0o600 });
    await fsp.rename(tmp, this.storePath);
  }

  /** Perfis em ordem alfabética. */
  async list() {
    const all = await this._load();
    return [...all].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  }

  async get(id) {
    const all = await this._load();
    return all.find((p) => p.id === id) || null;
  }

  /**
   * Cria ou atualiza um perfil.
   * @param {object} input - `{ id?, name, host, port, username }`
   */
  async save(input) {
    const all = await this._load();
    const clean = validate(input);

    const existing = typeof input.id === 'string' ? all.find((p) => p.id === input.id) : null;
    if (!existing && all.length >= MAX_PROFILES) {
      throw fail(`Limite de ${MAX_PROFILES} perfis. Apague um antes.`, 'LIMIT');
    }

    const profile = { id: existing ? existing.id : crypto.randomUUID(), ...clean };

    if (existing) {
      this.cache[all.indexOf(existing)] = profile;
    } else {
      this.cache.push(profile);
    }
    await this._save();
    return profile;
  }

  async remove(id) {
    const all = await this._load();
    const before = all.length;
    this.cache = all.filter((p) => p.id !== id);
    if (this.cache.length === before) return false;
    await this._save();
    return true;
  }
}

module.exports = {
  ProfileStore,
  validate,
  MAX_PROFILES,
  MAX_NAME_LENGTH,
};
