/**
 * SftpService - Navegação e transferência de arquivos sobre a sessão SSH já
 * autenticada (subsistema SFTP).
 *
 * Não abre conexão nova nem pede credenciais: usa o mesmo cliente ssh2 do
 * terminal, entregue por attach() quando a autenticação termina. O canal SFTP
 * é aberto sob demanda, na primeira operação, e fechado junto com a sessão.
 *
 * Fronteira de confiança: tudo que chega do Renderer é entrada não confiável.
 * Caminhos REMOTOS são validados aqui. Caminhos LOCAIS nunca vêm do Renderer:
 * o processo principal os obtém de diálogos nativos de abrir/salvar e os passa
 * a este serviço, de modo que um Renderer comprometido não consegue ler nem
 * gravar arquivos arbitrários nesta máquina.
 */
const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const { utils } = require('ssh2');

const { STATUS_CODE } = utils.sftp;

const MAX_PATH_LENGTH = 4096;
const MAX_NAME_LENGTH = 255;

// Teto de entradas devolvidas por listagem. Uma pasta com milhões de arquivos
// travaria a interface; o Renderer é avisado de que a lista foi cortada.
const MAX_ENTRIES = 5000;

// Quantos links simbólicos são resolvidos (stat) por listagem.
const MAX_SYMLINK_RESOLVE = 500;

const MAX_TRANSFERS = 4;

// Intervalo entre atualizações de progresso enviadas à interface.
const PROGRESS_INTERVAL_MS = 250;

/** Erro com código estável, para o chamador distinguir casos sem ler texto. */
function fail(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/** Caminho remoto: string não vazia, sem byte nulo, tamanho limitado. */
function validateRemotePath(value) {
  if (typeof value !== 'string' || value.length === 0) {
    throw fail('Caminho remoto inválido.', 'INVALID_PATH');
  }
  if (value.length > MAX_PATH_LENGTH || value.includes('\0')) {
    throw fail('Caminho remoto inválido.', 'INVALID_PATH');
  }
  return value;
}

/**
 * Nome de um único componente (mkdir, rename). Recusa separador e as entradas
 * especiais: "../x" como nome seria um jeito de sair da pasta mostrada.
 */
function validateName(value) {
  if (typeof value !== 'string') {
    throw fail('Nome inválido.', 'INVALID_NAME');
  }
  const name = value.trim();
  if (!name) {
    throw fail('Informe um nome.', 'INVALID_NAME');
  }
  if (name === '.' || name === '..') {
    throw fail('Nome inválido.', 'INVALID_NAME');
  }
  if (name.length > MAX_NAME_LENGTH || name.includes('/') || name.includes('\0')) {
    throw fail(`Nome inválido: use até ${MAX_NAME_LENGTH} caracteres, sem "/".`, 'INVALID_NAME');
  }
  return name;
}

/** Caminho local vindo do processo principal (diálogo nativo): absoluto. */
function validateLocalPath(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0')) {
    throw fail('Caminho local inválido.', 'INVALID_PATH');
  }
  return value;
}

function joinRemote(dir, name) {
  return dir.endsWith('/') ? dir + name : `${dir}/${name}`;
}

function parentOf(remotePath) {
  if (remotePath === '/') {
    return null;
  }
  const trimmed = remotePath.replace(/\/+$/, '');
  const idx = trimmed.lastIndexOf('/');
  if (idx < 0) {
    return null;
  }
  return idx === 0 ? '/' : trimmed.slice(0, idx);
}

/** Traduz a falha do protocolo em algo que o usuário consiga resolver. */
function describeError(err, remotePath) {
  const target = remotePath ? ` "${remotePath}"` : '';
  switch (err && err.code) {
    case STATUS_CODE.NO_SUCH_FILE:
      return `O caminho${target} não existe.`;
    case STATUS_CODE.PERMISSION_DENIED:
      return `Sem permissão de acesso${target}.`;
    case STATUS_CODE.OP_UNSUPPORTED:
      return 'O servidor SFTP não suporta esta operação.';
    case STATUS_CODE.NO_CONNECTION:
    case STATUS_CODE.CONNECTION_LOST:
      return 'A conexão com o servidor foi perdida.';
    case STATUS_CODE.FAILURE:
      return `O servidor recusou a operação${target}: ${err.message}`;
    default:
      return err && err.message ? err.message : 'Erro desconhecido no SFTP.';
  }
}

/** Marca um erro como já traduzido, para describeError não reescrevê-lo. */
function friendly(err, remotePath) {
  if (err && err.expected) {
    return err;
  }
  const out = new Error(describeError(err, remotePath));
  out.code = err && err.code;
  out.expected = true;
  return out;
}

/** Converte a API de callback do ssh2 em Promise. */
function call(sftp, method, ...args) {
  return new Promise((resolve, reject) => {
    sftp[method](...args, (err, result) => (err ? reject(err) : resolve(result)));
  });
}

class SftpService extends EventEmitter {
  constructor() {
    super();
    /** Cliente ssh2 autenticado. Só existe enquanto a sessão está ativa. */
    this.client = null;
    this.sftp = null;
    this.sftpPromise = null;
    /** @type {Map<number, object>} transferências em andamento */
    this.transfers = new Map();
    this.nextId = 1;
  }

  /** Passa a usar uma sessão SSH já autenticada (chamado no evento `ready`). */
  attach(client) {
    this.client = client;
  }

  /**
   * Cancela transferências, fecha o canal SFTP e esquece o cliente. Recebe o
   * cliente que está sendo encerrado para ignorar avisos atrasados de uma
   * conexão anterior, como faz o PortForwarder.
   */
  detach(client) {
    if (client && client !== this.client) {
      return;
    }
    this.client = null;

    for (const transfer of [...this.transfers.values()]) {
      transfer.abort('A sessão SSH foi encerrada.');
    }

    const sftp = this.sftp;
    this.sftp = null;
    this.sftpPromise = null;
    if (sftp) {
      try {
        sftp.end();
      } catch (_) {}
    }

    // A fila de transferências escuta isto para encerrar o que ainda não começou.
    this.emit('detached');
  }

  /** Há sessão utilizável? */
  get available() {
    return this.client !== null;
  }

  /** Abre o canal SFTP uma única vez e o reaproveita. */
  _getSftp() {
    if (!this.client) {
      return Promise.reject(fail('Sem sessão SSH ativa.', 'NO_SESSION'));
    }
    if (this.sftp) {
      return Promise.resolve(this.sftp);
    }
    if (this.sftpPromise) {
      return this.sftpPromise;
    }

    const client = this.client;
    const promise = new Promise((resolve, reject) => {
      client.sftp((err, sftp) => {
        if (err) {
          const out = fail(
            'O servidor não ofereceu o SFTP. Verifique o "Subsystem sftp" no sshd_config ' +
              'e se o usuário tem permissão de usá-lo.',
            'SFTP_UNAVAILABLE'
          );
          out.expected = true;
          reject(out);
          return;
        }

        // A sessão pode ter acabado enquanto o subsistema abria.
        if (this.client !== client) {
          try {
            sftp.end();
          } catch (_) {}
          reject(fail('A sessão SSH foi encerrada.', 'NO_SESSION'));
          return;
        }

        // Sem listener de 'error' o Node derrubaria o processo principal.
        sftp.on('error', () => {});
        sftp.on('close', () => {
          if (this.sftp === sftp) {
            this.sftp = null;
            this.sftpPromise = null;
          }
        });

        this.sftp = sftp;
        resolve(sftp);
      });
    });

    this.sftpPromise = promise;
    promise.catch(() => {
      if (this.sftpPromise === promise) {
        this.sftpPromise = null;
      }
    });
    return promise;
  }

  /**
   * Lista uma pasta. `null` (ou ".") mostra a pasta inicial do usuário.
   * Devolve o caminho já resolvido pelo servidor (realpath), de onde a
   * interface sabe o caminho real e o da pasta acima.
   */
  async list(dir = '.') {
    const target = dir === null || dir === undefined ? '.' : validateRemotePath(dir);
    try {
      const sftp = await this._getSftp();
      const real = await call(sftp, 'realpath', target);
      const raw = await call(sftp, 'readdir', real);

      const visible = raw.filter((e) => e.filename !== '.' && e.filename !== '..');
      const truncated = visible.length > MAX_ENTRIES;
      const slice = truncated ? visible.slice(0, MAX_ENTRIES) : visible;

      let resolved = 0;
      const entries = [];
      for (const e of slice) {
        const attrs = e.attrs;
        let type = 'other';
        let symlink = false;

        if (attrs.isDirectory()) {
          type = 'dir';
        } else if (attrs.isFile()) {
          type = 'file';
        } else if (attrs.isSymbolicLink()) {
          symlink = true;
          // Um link para pasta precisa ser navegável; só o stat diz o destino.
          if (resolved < MAX_SYMLINK_RESOLVE) {
            resolved++;
            try {
              const dest = await call(sftp, 'stat', joinRemote(real, e.filename));
              type = dest.isDirectory() ? 'dir' : dest.isFile() ? 'file' : 'other';
            } catch (_) {
              type = 'other'; // link quebrado
            }
          }
        }

        entries.push({
          name: e.filename,
          type,
          symlink,
          size: attrs.size || 0,
          mtimeMs: (attrs.mtime || 0) * 1000,
          mode: (attrs.mode || 0) & 0o7777,
        });
      }

      entries.sort((a, b) => {
        const aDir = a.type === 'dir' ? 0 : 1;
        const bDir = b.type === 'dir' ? 0 : 1;
        return aDir - bDir || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
      });

      return { path: real, parent: parentOf(real), entries, truncated };
    } catch (err) {
      throw friendly(err, target === '.' ? null : target);
    }
  }

  /** O caminho existe? (não segue link simbólico) */
  async exists(remotePath) {
    const p = validateRemotePath(remotePath);
    try {
      const sftp = await this._getSftp();
      await call(sftp, 'lstat', p);
      return true;
    } catch (err) {
      if (err && err.code === STATUS_CODE.NO_SUCH_FILE) {
        return false;
      }
      throw friendly(err, p);
    }
  }

  /**
   * Tipo de um caminho sem seguir link simbólico: 'file', 'dir', 'link' ou
   * 'other', com o tamanho. É o que a fila usa antes de transferir.
   */
  async statEntry(remotePath) {
    const p = validateRemotePath(remotePath);
    try {
      const sftp = await this._getSftp();
      const st = await call(sftp, 'lstat', p);
      const type = st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other';
      return { path: p, type, size: st.size || 0 };
    } catch (err) {
      throw friendly(err, p);
    }
  }

  async mkdir(dir, name) {
    const parent = validateRemotePath(dir);
    const target = joinRemote(parent, validateName(name));
    try {
      const sftp = await this._getSftp();
      if (await this.exists(target)) {
        throw fail(`Já existe um item chamado "${path.posix.basename(target)}" nesta pasta.`, 'EXISTS');
      }
      await call(sftp, 'mkdir', target);
      return target;
    } catch (err) {
      if (err && err.code === 'EXISTS') {
        err.expected = true;
        throw err;
      }
      throw friendly(err, target);
    }
  }

  /** Renomeia dentro da mesma pasta: o novo nome é só um nome, nunca um caminho. */
  async rename(remotePath, newName) {
    const from = validateRemotePath(remotePath);
    if (from === '/') {
      throw friendly(fail('A raiz não pode ser renomeada.', 'INVALID_PATH'));
    }
    const name = validateName(newName);
    const to = joinRemote(parentOf(from) || '/', name);
    try {
      const sftp = await this._getSftp();
      if (to === from) {
        return to;
      }
      if (await this.exists(to)) {
        throw fail(`Já existe um item chamado "${name}" nesta pasta.`, 'EXISTS');
      }
      await call(sftp, 'rename', from, to);
      return to;
    } catch (err) {
      if (err && err.code === 'EXISTS') {
        err.expected = true;
        throw err;
      }
      throw friendly(err, from);
    }
  }

  /**
   * Apaga um arquivo ou uma pasta VAZIA. Apagar pasta com conteúdo é
   * deliberadamente recusado: uma exclusão recursiva por engano é irreversível.
   */
  async remove(remotePath) {
    const p = validateRemotePath(remotePath);
    if (p.replace(/\/+$/, '') === '') {
      throw friendly(fail('A raiz não pode ser apagada.', 'INVALID_PATH'));
    }
    try {
      const sftp = await this._getSftp();
      const st = await call(sftp, 'lstat', p);
      if (st.isDirectory()) {
        const children = await call(sftp, 'readdir', p);
        if (children.some((c) => c.filename !== '.' && c.filename !== '..')) {
          throw fail('A pasta não está vazia. Apague o conteúdo antes.', 'NOT_EMPTY');
        }
        await call(sftp, 'rmdir', p);
        return 'dir';
      }
      await call(sftp, 'unlink', p);
      return 'file';
    } catch (err) {
      if (err && err.code === 'NOT_EMPTY') {
        err.expected = true;
        throw err;
      }
      throw friendly(err, p);
    }
  }

  /** Transferências em andamento. */
  list_transfers() {
    return [...this.transfers.values()].map((t) => this._info(t));
  }

  /** Cancela uma transferência em andamento. */
  cancel(id) {
    const transfer = this.transfers.get(Number(id));
    if (!transfer) {
      return false;
    }
    transfer.abort('Transferência cancelada.', true);
    return true;
  }

  /**
   * Baixa um arquivo remoto. Devolve assim que a transferência começa; o
   * andamento e o fim chegam pelo evento 'transfer-update'.
   *
   * Grava em "<destino>.part" e só renomeia ao final com o tamanho conferido,
   * então um download interrompido nunca deixa um arquivo truncado com o nome
   * final — nem destrói um arquivo anterior no mesmo lugar.
   */
  async download(remotePath, localPath) {
    const remote = validateRemotePath(remotePath);
    const local = validateLocalPath(localPath);
    this._assertCapacity();

    let sftp;
    let st;
    try {
      sftp = await this._getSftp();
      st = await call(sftp, 'stat', remote);
    } catch (err) {
      throw friendly(err, remote);
    }
    if (!st.isFile()) {
      throw friendly(fail('Só é possível baixar arquivos, não pastas.', 'NOT_A_FILE'));
    }

    const transfer = this._register({
      direction: 'download',
      name: path.posix.basename(remote),
      remotePath: remote,
      localPath: local,
      total: st.size,
    });

    const part = `${local}.part`;
    this._run(transfer, async () => {
      const rs = sftp.createReadStream(remote);
      const ws = fs.createWriteStream(part);
      transfer.streams = [rs, ws];
      rs.on('data', (chunk) => {
        transfer.transferred += chunk.length;
      });

      try {
        await this._pump(transfer, rs, ws);

        // O que vale é o que está no disco, não o que foi lido da rede: se a
        // gravação local ficou pela metade, o arquivo final não é criado.
        const written = (await fs.promises.stat(part)).size;
        transfer.transferred = written;
        if (written !== transfer.total) {
          throw fail(
            `Tamanho divergente: esperado ${transfer.total} bytes, gravado ${written}.`,
            'SIZE_MISMATCH'
          );
        }
        await fs.promises.rename(part, local);
      } catch (err) {
        await fs.promises.unlink(part).catch(() => {});
        throw err;
      }
    });

    return this._info(transfer);
  }

  /**
   * Envia um arquivo local para `remoteDir`, com o mesmo nome (ou
   * `remoteName`, usado pela fila para "manter os dois"). Sem `overwrite`, um
   * arquivo já existente é recusado com código EXISTS (a criação é exclusiva,
   * então não há corrida entre checar e gravar).
   */
  async upload(localPath, remoteDir, { overwrite = false, remoteName = null } = {}) {
    const local = validateLocalPath(localPath);
    const dir = validateRemotePath(remoteDir);
    this._assertCapacity();

    let st;
    try {
      st = await fs.promises.stat(local);
    } catch (err) {
      throw friendly(fail(`Não foi possível ler o arquivo local: ${err.message}`, 'LOCAL_READ'));
    }
    if (!st.isFile()) {
      throw friendly(fail('Só é possível enviar arquivos, não pastas.', 'NOT_A_FILE'));
    }

    const name = remoteName === null ? path.basename(local) : remoteName;
    const remote = joinRemote(dir, validateName(name));

    let sftp;
    try {
      sftp = await this._getSftp();
      if (!overwrite && (await this.exists(remote))) {
        throw fail(`Já existe um arquivo chamado "${name}" nesta pasta.`, 'EXISTS');
      }
    } catch (err) {
      if (err && err.code === 'EXISTS') {
        err.expected = true;
        throw err;
      }
      throw friendly(err, remote);
    }

    const transfer = this._register({
      direction: 'upload',
      name,
      remotePath: remote,
      localPath: local,
      total: st.size,
    });

    this._run(transfer, async () => {
      const rs = fs.createReadStream(local);
      const ws = sftp.createWriteStream(remote, { flags: overwrite ? 'w' : 'wx' });
      transfer.streams = [rs, ws];
      transfer.progressSource = () => ws.bytesWritten;

      try {
        await this._pump(transfer, rs, ws);
        transfer.transferred = ws.bytesWritten;
        if (transfer.transferred !== transfer.total) {
          throw fail(
            `Tamanho divergente: enviados ${transfer.transferred} de ${transfer.total} bytes.`,
            'SIZE_MISMATCH'
          );
        }
      } catch (err) {
        // Um envio que falha não deixa um arquivo pela metade no servidor.
        // (Se a falha foi "já existe", o arquivo pertence a outra pessoa:
        // só apaga quando este envio é que o criou ou autorizou a troca.)
        if (!(err && err.code === STATUS_CODE.FAILURE && !overwrite)) {
          await call(sftp, 'unlink', remote).catch(() => {});
        }
        throw err;
      }
    });

    return this._info(transfer);
  }

  _assertCapacity() {
    if (this.transfers.size >= MAX_TRANSFERS) {
      throw friendly(
        fail(`Já há ${MAX_TRANSFERS} transferências em andamento. Aguarde uma terminar.`, 'BUSY')
      );
    }
  }

  _register(fields) {
    const transfer = {
      id: this.nextId++,
      transferred: 0,
      status: 'running',
      error: null,
      streams: [],
      cancelled: false,
      abortReason: null,
      progressSource: null,
      timer: null,
      ...fields,
    };

    transfer.abort = (reason, byUser = false) => {
      if (transfer.status !== 'running') {
        return;
      }
      transfer.cancelled = byUser;
      transfer.abortReason = reason;
      for (const s of transfer.streams) {
        s.destroy();
      }
    };

    this.transfers.set(transfer.id, transfer);
    this.emit('transfer-update', this._info(transfer));
    return transfer;
  }

  /** Executa o corpo da transferência e emite o desfecho. */
  _run(transfer, body) {
    transfer.timer = setInterval(() => {
      if (transfer.progressSource) {
        transfer.transferred = transfer.progressSource();
      }
      this.emit('transfer-update', this._info(transfer));
    }, PROGRESS_INTERVAL_MS);

    body()
      .then(() => {
        transfer.status = 'done';
      })
      .catch((err) => {
        if (transfer.abortReason) {
          transfer.status = transfer.cancelled ? 'cancelled' : 'error';
          transfer.error = transfer.abortReason;
        } else {
          transfer.status = 'error';
          transfer.error = describeError(err, transfer.remotePath);
        }
      })
      .finally(() => {
        clearInterval(transfer.timer);
        this.transfers.delete(transfer.id);
        this.emit('transfer-update', this._info(transfer));
      });
  }

  /**
   * Liga origem e destino e só resolve quando o destino fecha de forma limpa.
   *
   * Dois detalhes do ssh2 definem o critério:
   *
   * 1. A WriteStream do ssh2 NÃO emite 'finish': ela nasce com
   *    `emitClose: false` e chama destroy() dentro de _final, antes do
   *    callback, o que suprime o evento. Então `writableFinished` é sempre
   *    false em 'close' e não distingue fim normal de cancelamento.
   *
   * 2. Em compensação, ela só emite 'close' quando o fechamento do arquivo
   *    remoto foi confirmado pelo servidor; se falhar, vem 'error'.
   *
   * Daí o critério: a origem terminou ('end'), o destino fechou limpo
   * ('close') e nenhum cancelamento foi pedido. Quem confere se o conteúdo
   * chegou inteiro é o chamador, comparando bytes com o tamanho esperado.
   */
  _pump(transfer, rs, ws) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let sourceEnded = false;

      const finish = (err) => {
        if (settled) {
          return;
        }
        settled = true;
        if (err) {
          rs.destroy();
          ws.destroy();
          reject(err);
        } else {
          resolve();
        }
      };

      const interrupted = () =>
        transfer.abortReason ? fail(transfer.abortReason) : fail('A transferência foi interrompida.');

      rs.on('error', finish);
      ws.on('error', finish);

      rs.on('end', () => {
        sourceEnded = true;
      });

      // A origem fechar sem ter terminado significa que a leitura foi cortada.
      rs.on('close', () => {
        if (!sourceEnded) {
          finish(interrupted());
        }
      });

      ws.on('close', () => {
        finish(sourceEnded && !transfer.abortReason ? null : interrupted());
      });

      rs.pipe(ws);
    });
  }

  _info(t) {
    return {
      id: t.id,
      direction: t.direction,
      name: t.name,
      remotePath: t.remotePath,
      transferred: t.transferred,
      total: t.total,
      status: t.status,
      error: t.error,
    };
  }
}

module.exports = {
  SftpService,
  validateRemotePath,
  validateName,
  validateLocalPath,
  joinRemote,
  parentOf,
  describeError,
  MAX_TRANSFERS,
};
