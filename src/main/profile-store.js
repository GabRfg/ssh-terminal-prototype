/**
 * profile-store.js - Conexões salvas, com a senha cifrada pelo sistema.
 *
 * A regra que organiza o módulo: **a senha nunca sai do processo principal.**
 *
 * O Renderer lista perfis, escolhe um e manda conectar pelo `id`. O que ele
 * recebe de volta tem `hasPassword: true/false` e mais nada sobre o segredo —
 * nem cifrado. Quem junta a senha à configuração de conexão é o `main.js`, na
 * hora de chamar o `SshService`. Assim um Renderer comprometido pode no máximo
 * disparar uma conexão para um servidor que o próprio usuário cadastrou; não
 * consegue ler a senha nem mandá-la para outro lugar.
 *
 * A cifra entra por injeção (`secrets`), não por `require('electron')`: o
 * `safeStorage` só existe dentro do app, e o módulo precisa ser testável em
 * Node puro como os outros stores daqui.
 *
 * O que o `safeStorage` garante, e o que não garante: no Windows ele usa a
 * DPAPI, no macOS o Keychain e no Linux o chaveiro da sessão. A chave é do
 * usuário do sistema operacional, então o arquivo copiado para outra máquina
 * não decifra. Mas qualquer programa rodando COMO ESSE MESMO USUÁRIO consegue
 * decifrar — é proteção contra quem lê o disco, não contra quem já executa
 * código na conta. Vale o mesmo que o `~/.ssh` sem passphrase.
 */
const crypto = require('crypto');
const fsp = require('fs/promises');
const path = require('path');

const MAX_PROFILES = 50;
const MAX_NAME_LENGTH = 60;
const MAX_HOST_LENGTH = 253;
const MAX_USERNAME_LENGTH = 64;
const MAX_PASSWORD_LENGTH = 1024;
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
 * Valida e normaliza o que veio do Renderer. O objeto de saída é montado do
 * zero: qualquer campo a mais que chegue junto é descartado, inclusive um
 * `secret` que alguém tentasse injetar já cifrado.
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

function checkPassword(password) {
  if (typeof password !== 'string') throw fail('Senha inválida.', 'INVALID_PASSWORD');
  if (password.length === 0) throw fail('Senha vazia.', 'INVALID_PASSWORD');
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw fail(`A senha passa de ${MAX_PASSWORD_LENGTH} caracteres.`, 'INVALID_PASSWORD');
  }
  return password;
}

/** Cifra ausente: tudo funciona, menos guardar senha. */
const NO_SECRETS = {
  async available() {
    return false;
  },
  reason: 'A cifra do sistema não está disponível.',
  async encrypt() {
    throw fail('A cifra do sistema não está disponível.', 'NO_ENCRYPTION');
  },
  async decrypt() {
    throw fail('A cifra do sistema não está disponível.', 'NO_ENCRYPTION');
  },
};

class ProfileStore {
  /**
   * @param {object} options
   * @param {string} options.storePath - JSON com os perfis
   * @param {object} [options.secrets] - Adaptador de cifra:
   *   `available(): Promise<boolean>`,
   *   `encrypt(texto): Promise<Buffer>`,
   *   `decrypt(buffer): Promise<{ value: string, shouldReEncrypt?: boolean }>`,
   *   `reason: string` explicando a indisponibilidade, quando houver.
   */
  constructor({ storePath, secrets = NO_SECRETS }) {
    this.storePath = storePath;
    this.secrets = secrets;
    /** @type {Array<object>|null} */
    this.cache = null;
  }

  /** A cifra do sistema está utilizável? */
  async encryptionAvailable() {
    try {
      return await this.secrets.available();
    } catch (_) {
      return false;
    }
  }

  /** Motivo de não ser possível guardar senha, ou null. */
  encryptionReason() {
    return this.secrets.reason || null;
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

  /** Revalida uma entrada do disco; descarta o que não fizer sentido. */
  _sanitizeStored(p) {
    try {
      const clean = validate(p);
      return {
        id: typeof p.id === 'string' && p.id.length <= 64 ? p.id : crypto.randomUUID(),
        ...clean,
        secret: typeof p.secret === 'string' && p.secret.length <= 8192 ? p.secret : null,
        lastUsedAt: typeof p.lastUsedAt === 'string' ? p.lastUsedAt : null,
      };
    } catch (_) {
      // Perfil editado à mão com host inválido some em vez de derrubar a lista.
      return null;
    }
  }

  async _save() {
    await fsp.mkdir(path.dirname(this.storePath), { recursive: true });
    const body = JSON.stringify({ version: 1, profiles: this.cache }, null, 2);

    // Gravação atômica e 0600, como os outros stores: o arquivo guarda
    // segredo cifrado, e nem o cifrado precisa ser legível por outros.
    const tmp = `${this.storePath}.tmp`;
    await fsp.writeFile(tmp, body, { mode: 0o600 });
    await fsp.rename(tmp, this.storePath);
  }

  /** O que o Renderer pode ver. Nunca inclui o segredo, nem cifrado. */
  _public(p) {
    return {
      id: p.id,
      name: p.name,
      host: p.host,
      port: p.port,
      username: p.username,
      hasPassword: Boolean(p.secret),
      lastUsedAt: p.lastUsedAt,
    };
  }

  /** Perfis para a interface: usados por último primeiro. */
  async list() {
    const all = await this._load();
    return [...all]
      .sort((a, b) => {
        if (a.lastUsedAt && b.lastUsedAt) return b.lastUsedAt.localeCompare(a.lastUsedAt);
        if (a.lastUsedAt) return -1;
        if (b.lastUsedAt) return 1;
        return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
      })
      .map((p) => this._public(p));
  }

  /**
   * Cria ou atualiza um perfil.
   *
   * @param {object} input - `{ id?, name, host, port, username, savePassword, password? }`
   *   `password` só vem quando a pessoa digitou uma agora. Sem ela e com
   *   `savePassword` ligado, o segredo que já existia é mantido.
   */
  async save(input) {
    const all = await this._load();
    const clean = validate(input);
    const savePassword = Boolean(input.savePassword);

    const existing = typeof input.id === 'string' ? all.find((p) => p.id === input.id) : null;
    if (!existing && all.length >= MAX_PROFILES) {
      throw fail(`Limite de ${MAX_PROFILES} perfis. Apague um antes.`, 'LIMIT');
    }

    let secret = existing ? existing.secret : null;

    // A senha era daquele destino. Mudou host, porta ou usuário, a senha
    // guardada deixa de valer — e mantê-la significaria enviá-la para um
    // servidor diferente do que a recebeu.
    const destinoMudou = existing
      && (existing.host !== clean.host
        || existing.port !== clean.port
        || existing.username !== clean.username);
    if (destinoMudou) secret = null;

    if (!savePassword) {
      // Desmarcar "salvar senha" apaga o que estava guardado, não só deixa
      // de atualizar.
      secret = null;
    } else if (typeof input.password === 'string' && input.password.length > 0) {
      checkPassword(input.password);
      if (!(await this.encryptionAvailable())) {
        throw fail(
          `Não é possível guardar a senha: ${this.encryptionReason() || 'a cifra do sistema não está disponível.'}`,
          'NO_ENCRYPTION'
        );
      }
      secret = (await this.secrets.encrypt(input.password)).toString('base64');
    }

    const profile = {
      id: existing ? existing.id : crypto.randomUUID(),
      ...clean,
      secret,
      lastUsedAt: existing ? existing.lastUsedAt : null,
    };

    if (existing) {
      this.cache[all.indexOf(existing)] = profile;
    } else {
      this.cache.push(profile);
    }
    await this._save();
    return this._public(profile);
  }

  async remove(id) {
    const all = await this._load();
    const before = all.length;
    this.cache = all.filter((p) => p.id !== id);
    if (this.cache.length === before) return false;
    await this._save();
    return true;
  }

  async get(id) {
    const all = await this._load();
    const found = all.find((p) => p.id === id);
    return found ? this._public(found) : null;
  }

  /**
   * Dados de conexão de um perfil, **com a senha em claro**.
   *
   * Só o processo principal chama isto, no momento de conectar. O resultado
   * não pode ser devolvido por nenhum canal IPC.
   */
  async credentials(id) {
    const all = await this._load();
    const profile = all.find((p) => p.id === id);
    if (!profile) throw fail('Perfil não encontrado.', 'NOT_FOUND');

    let password;
    if (profile.secret) {
      try {
        const out = await this.secrets.decrypt(Buffer.from(profile.secret, 'base64'));
        password = out.value;

        // Chave do sistema rotacionada: o safeStorage pede para regravar.
        if (out.shouldReEncrypt && (await this.encryptionAvailable())) {
          profile.secret = (await this.secrets.encrypt(password)).toString('base64');
          await this._save();
        }
      } catch (_) {
        // Arquivo vindo de outra máquina ou de outro usuário do sistema, ou
        // chaveiro trocado. A senha some e a conexão pede para digitar, em
        // vez de o app falhar sem explicação.
        profile.secret = null;
        await this._save();
        password = undefined;
      }
    }

    profile.lastUsedAt = new Date().toISOString();
    await this._save();

    return {
      host: profile.host,
      port: profile.port,
      username: profile.username,
      password,
    };
  }
}

module.exports = {
  ProfileStore,
  validate,
  NO_SECRETS,
  MAX_PROFILES,
  MAX_NAME_LENGTH,
  MAX_PASSWORD_LENGTH,
};
