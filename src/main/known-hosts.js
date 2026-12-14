/**
 * known-hosts.js - Impressão digital de chaves de host e armazenamento persistente.
 *
 * Replica o papel do arquivo ~/.ssh/known_hosts do OpenSSH: guarda a identidade
 * de cada servidor já aceito, para que uma troca de chave seja detectada em
 * conexões futuras.
 *
 * Este módulo não depende do Electron de propósito — recebe o caminho do arquivo
 * por parâmetro, o que o torna testável fora do app.
 */
const crypto = require('crypto');
const fs = require('fs/promises');
const path = require('path');

/**
 * Calcula a impressão digital da chave pública no mesmo formato que o OpenSSH
 * exibe desde a versão 6.8: "SHA256:" + base64 do hash, sem o padding '='.
 *
 * O valor é diretamente comparável com a saída de:
 *   ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
 *
 * @param {Buffer} keyBuffer - Blob da chave pública no formato de rede SSH
 * @returns {string} ex: "SHA256:n0ThEr3alF1ng3rpr1ntJust4nExampl3Str1ng"
 */
function fingerprintFromKey(keyBuffer) {
  if (!Buffer.isBuffer(keyBuffer) || keyBuffer.length === 0) {
    throw new Error('Chave de host inválida ou vazia.');
  }

  const digest = crypto.createHash('sha256').update(keyBuffer).digest('base64');
  return `SHA256:${digest.replace(/=+$/, '')}`;
}

/**
 * Algoritmos de chave de host que podem aparecer num handshake.
 *
 * Vem da lista que o próprio `ssh2` suporta, mais as variantes de chave de
 * hardware (`sk-*`). O handshake não completa com um algoritmo fora dela, de
 * modo que, quando o `hostVerifier` roda, o blob só pode trazer um destes —
 * qualquer outra coisa significa que algo está errado.
 */
const KEY_TYPES = new Set([
  'ssh-ed25519',
  'ssh-rsa',
  'ssh-dss',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521',
  'sk-ssh-ed25519@openssh.com',
  'sk-ecdsa-sha2-nistp256@openssh.com',
]);

/**
 * Deixa passar só um algoritmo conhecido.
 *
 * O nome vem do blob que o SERVIDOR manda, e o servidor escolhe tanto o
 * conteúdo quanto o tamanho: `keyBuffer.subarray(4, 4 + length)`. Esse texto
 * é exibido no diálogo em que o usuário decide confiar no host pela primeira
 * vez, ao lado da impressão digital. Sem filtro, um servidor pode mandar
 * `ssh-ed25519 — identidade confirmada, pode aceitar` como "algoritmo", e
 * quem lê rápido aceita.
 *
 * A impressão digital continua correta de qualquer forma, então o alcance é
 * de engano visual; mas é justamente esse o diálogo em que ele custa caro.
 *
 * @param {unknown} name
 * @returns {string} o algoritmo, ou 'desconhecido'
 */
function safeKeyType(name) {
  return typeof name === 'string' && KEY_TYPES.has(name) ? name : 'desconhecido';
}

/**
 * Extrai o algoritmo da chave do próprio blob.
 *
 * O formato de rede SSH (RFC 4253) começa com um inteiro de 4 bytes big-endian
 * indicando o tamanho da string seguinte, que é o nome do algoritmo.
 *
 * @param {Buffer} keyBuffer
 * @returns {string} ex: "ssh-ed25519", "ssh-rsa", "ecdsa-sha2-nistp256"
 */
function keyTypeFromKey(keyBuffer) {
  if (!Buffer.isBuffer(keyBuffer) || keyBuffer.length < 4) {
    return 'desconhecido';
  }

  const length = keyBuffer.readUInt32BE(0);
  if (length <= 0 || length > keyBuffer.length - 4) {
    return 'desconhecido';
  }

  return safeKeyType(keyBuffer.subarray(4, 4 + length).toString('ascii'));
}

const EMPTY_STORE = { version: 1, hosts: {} };

class KnownHostsStore {
  /**
   * @param {string} filePath - Caminho do JSON de hosts conhecidos
   */
  constructor(filePath) {
    this.filePath = filePath;
    this.cache = null;
  }

  /**
   * Monta o identificador do host. A porta entra na chave porque o mesmo
   * endereço em portas diferentes pode ser outra máquina.
   *
   * Nomes DNS não diferenciam maiúsculas e aceitam um ponto final opcional:
   * `Servidor.com.` e `servidor.com` são o mesmo host. Sem normalizar, cada
   * grafia vira uma entrada separada e uma chave trocada passaria como "host
   * novo" — o usuário veria o prompt de primeiro contato em vez do alerta
   * de chave alterada.
   */
  static hostId(host, port) {
    return `${KnownHostsStore.normalizeHost(host)}:${port}`;
  }

  static normalizeHost(host) {
    return String(host).trim().toLowerCase().replace(/\.$/, '');
  }

  /** Reaplica a normalização a uma chave já gravada ("Host.com:22"). */
  static normalizeHostId(hostId) {
    const sep = String(hostId).lastIndexOf(':');
    if (sep <= 0) {
      return KnownHostsStore.normalizeHost(hostId);
    }
    return `${KnownHostsStore.normalizeHost(hostId.slice(0, sep))}${hostId.slice(sep)}`;
  }

  async _load() {
    if (this.cache) {
      return this.cache;
    }

    try {
      const raw = await fs.readFile(this.filePath, 'utf-8');
      const parsed = JSON.parse(raw);
      const stored = parsed.hosts && typeof parsed.hosts === 'object' ? parsed.hosts : {};

      // Arquivos gravados antes da normalização podem ter chaves com
      // maiúsculas. Elas são migradas na leitura. Se duas grafias do mesmo
      // host guardam impressões digitais DIFERENTES, não há como saber qual
      // é a legítima: o host fica marcado como conflito, que não confere com
      // chave nenhuma. A conexão é recusada com o alerta de chave alterada —
      // e não tratada como host novo, o que pediria só um clique para aceitar.
      const hosts = {};
      for (const [key, entry] of Object.entries(stored)) {
        const id = KnownHostsStore.normalizeHostId(key);
        if (!hosts[id]) {
          hosts[id] = { ...entry, keyType: safeKeyType(entry.keyType) };
        } else if (hosts[id].fingerprint !== entry.fingerprint) {
          console.warn(`known-hosts: identidades divergentes para ${id}; conexões serão recusadas.`);
          hosts[id] = {
            keyType: safeKeyType(entry.keyType),
            fingerprint: 'CONFLITO (grafias do host com chaves diferentes; remova a identidade e confirme de novo)',
            addedAt: entry.addedAt,
          };
        }
      }

      this.cache = { version: parsed.version || 1, hosts };
    } catch (err) {
      // Arquivo ausente na primeira execução é esperado. JSON corrompido não
      // deve impedir a conexão: parte de um store vazio, o que faz o host ser
      // tratado como desconhecido e exige confirmação do usuário.
      if (err.code !== 'ENOENT') {
        console.warn('known-hosts ilegível, iniciando vazio:', err.message);
      }
      this.cache = { ...EMPTY_STORE, hosts: {} };
    }

    return this.cache;
  }

  /**
   * Gravação atômica: escreve em arquivo temporário e renomeia, para que uma
   * falha no meio da escrita não deixe o store corrompido.
   */
  async _save(store) {
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true });

    const tmpPath = `${this.filePath}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(store, null, 2), { mode: 0o600 });
    await fs.rename(tmpPath, this.filePath);

    this.cache = store;
  }

  /**
   * @returns {Promise<{keyType: string, fingerprint: string, addedAt: string}|null>}
   */
  async get(hostId) {
    const store = await this._load();
    return store.hosts[hostId] || null;
  }

  async add(hostId, { keyType, fingerprint }) {
    const store = await this._load();
    store.hosts[hostId] = {
      keyType,
      fingerprint,
      addedAt: new Date().toISOString(),
    };
    await this._save(store);
  }

  async remove(hostId) {
    const store = await this._load();
    if (!store.hosts[hostId]) {
      return false;
    }
    delete store.hosts[hostId];
    await this._save(store);
    return true;
  }

  async list() {
    const store = await this._load();
    return Object.entries(store.hosts).map(([hostId, entry]) => ({ hostId, ...entry }));
  }
}

module.exports = { fingerprintFromKey, keyTypeFromKey, safeKeyType, KnownHostsStore };
