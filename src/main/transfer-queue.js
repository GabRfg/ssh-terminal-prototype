/**
 * TransferQueue - Filas de upload e download do painel duplo.
 *
 * Fica entre a interface e o SftpService. O serviço transfere UM arquivo por
 * vez, com no máximo MAX_TRANSFERS simultâneos; a fila acrescenta:
 *   - pastas inteiras (percorridas sem seguir links, nos dois lados);
 *   - espera em vez de erro quando o limite de simultâneas está cheio;
 *   - conflito de nome decidido pelo usuário (substituir, manter os dois,
 *     pular, cancelar — com "fazer o mesmo nos demais");
 *   - itens pulados visíveis na fila, com o motivo;
 *   - um log das operações.
 *
 * Segurança: todo destino local passa por LocalFiles.destination(), que
 * aplica as regras de nome do Windows e confere contenção na pasta
 * autorizada. Nomes vindos do servidor nunca viram caminho sem essa checagem.
 */
const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const { checkLocalName, displayName, nextFreeName } = require('./file-names');
const { joinRemote } = require('./sftp-service');

const DEFAULT_LIMITS = { maxFiles: 10000, maxDepth: 32, confirmAbove: 200, maxSkippedItems: 200, keepFinished: 500 };
const FINAL = new Set(['done', 'error', 'cancelled', 'skipped']);

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KiB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MiB`;
  return `${(n / 1024 ** 3).toFixed(2)} GiB`;
}

class TransferQueue extends EventEmitter {
  /**
   * @param {object} o
   * @param {import('./sftp-service').SftpService} o.sftp
   * @param {import('./local-files').LocalFiles} o.localFiles
   * @param {(info: object) => Promise<{action: string, applyToAll?: boolean}>} o.resolveConflict
   * @param {(summary: object) => Promise<boolean>} o.confirmBatch
   * @param {number} [o.concurrency]
   * @param {object} [o.limits]
   */
  constructor({ sftp, localFiles, resolveConflict, confirmBatch, concurrency = 2, limits = {} }) {
    super();
    this.sftp = sftp;
    this.localFiles = localFiles;
    this.resolveConflict = resolveConflict;
    this.confirmBatch = confirmBatch;
    this.concurrency = concurrency;
    this.limits = { ...DEFAULT_LIMITS, ...limits };

    /** @type {Map<number, object>} */
    this.items = new Map();
    this.batches = new Map();
    this.byServiceId = new Map();
    this.nextItem = 1;
    this.nextBatch = 1;
    this.running = 0;
    this.retryTimer = null;

    this.sftp.on('transfer-update', (t) => this._onServiceUpdate(t));
    this.sftp.on('detached', () => this._sessionEnded());
  }

  // ------------------------------------------------------------ entrada

  /**
   * Envia arquivos e pastas desta máquina. `sources` já foram validados pelo
   * main.js (LocalFiles.fileForUpload ou diálogo nativo).
   *
   * @param {{abs: string, type: 'file'|'dir', size: number}[]} sources
   * @param {string} remoteDir
   */
  async enqueueUpload(sources, remoteDir) {
    const batch = this._newBatch('upload', remoteDir);
    const files = [];
    const dirs = [];
    const skipped = [];
    let recursive = false;

    for (const src of sources) {
      const name = path.basename(src.abs);
      if (src.type === 'dir') {
        recursive = true;
        dirs.push([name]);
        const walked = await this.localFiles.walk(src.abs, this.limits);
        for (const d of walked.dirs) dirs.push([name, ...d]);
        for (const f of walked.files) files.push({ abs: f.abs, rel: [name, ...f.rel], size: f.size });
        for (const s of walked.skipped) skipped.push({ name: `${name}/${s.name}`, reason: s.reason });
      } else {
        files.push({ abs: src.abs, rel: [name], size: src.size });
      }
    }

    if (!(await this._confirm(batch, { recursive, files, skipped, destination: remoteDir, label: this._label(sources.map((s) => path.basename(s.abs))) }))) {
      return this._cancelBatch(batch);
    }

    // Pastas remotas primeiro, na ordem em que foram encontradas (pai antes do filho).
    for (const rel of dirs) {
      const parent = rel.slice(0, -1).reduce((d, n) => joinRemote(d, n), remoteDir);
      try {
        await this.sftp.mkdir(parent, rel[rel.length - 1]);
      } catch (err) {
        if (err.code !== 'EXISTS') {
          this._log('error', `Não foi possível criar a pasta remota ${rel.join('/')}: ${err.message}`);
          return this._failBatch(batch, err.message);
        }
      }
    }

    for (const f of files) {
      this._addItem(batch, {
        direction: 'upload',
        name: f.rel[f.rel.length - 1],
        rel: f.rel,
        localPath: f.abs,
        remoteDir: f.rel.slice(0, -1).reduce((d, n) => joinRemote(d, n), remoteDir),
        size: f.size,
      });
    }
    this._addSkipped(batch, 'upload', skipped);
    this._logBatch(batch, files, skipped);
    this._pump();
    return this._batchInfo(batch);
  }

  /**
   * Baixa arquivos e pastas do servidor para uma pasta autorizada.
   * @param {{path: string, type: string, size: number}[]} remoteEntries - de SftpService.statEntry
   * @param {string} localDir - já validada por LocalFiles.resolve
   */
  async enqueueDownload(remoteEntries, localDir) {
    const batch = this._newBatch('download', localDir);
    const files = [];
    const dirs = [];
    const skipped = [];
    let recursive = false;

    for (const entry of remoteEntries) {
      const name = path.posix.basename(entry.path);
      const check = checkLocalName(name);
      if (!check.ok) {
        skipped.push({ name, reason: `nome inseguro: ${check.reason}` });
        continue;
      }
      if (entry.type === 'link') {
        skipped.push({ name, reason: 'link simbólico não seguido (abra o destino do link e baixe de lá)' });
      } else if (entry.type === 'dir') {
        recursive = true;
        dirs.push([name]);
        await this._walkRemote(entry.path, [name], 1, files, dirs, skipped);
      } else if (entry.type === 'file') {
        files.push({ remote: entry.path, rel: [name], size: entry.size });
      } else {
        skipped.push({ name, reason: 'não é arquivo comum' });
      }
    }

    if (!(await this._confirm(batch, { recursive, files, skipped, destination: localDir, label: this._label(remoteEntries.map((e) => path.posix.basename(e.path))) }))) {
      return this._cancelBatch(batch);
    }

    for (const rel of dirs) {
      const target = await this.localFiles.destination(localDir, rel);
      await fs.promises.mkdir(target, { recursive: true });
    }

    for (const f of files) {
      this._addItem(batch, {
        direction: 'download',
        name: f.rel[f.rel.length - 1],
        rel: f.rel,
        remotePath: f.remote,
        localDir,
        size: f.size,
      });
    }
    this._addSkipped(batch, 'download', skipped);
    this._logBatch(batch, files, skipped);
    this._pump();
    return this._batchInfo(batch);
  }

  /** "Baixar como...": destino escolhido no diálogo nativo de salvar. */
  enqueueDownloadTo(remoteEntry, localFile) {
    const batch = this._newBatch('download', path.dirname(localFile));
    this._addItem(batch, {
      direction: 'download',
      name: path.basename(localFile),
      remotePath: remoteEntry.path,
      fixedLocalPath: localFile,
      size: remoteEntry.size,
    });
    this._log('info', `Download de ${displayName(remoteEntry.path)} para ${localFile}`);
    this._pump();
    return this._batchInfo(batch);
  }

  async _walkRemote(dir, rel, depth, files, dirs, skipped) {
    const listing = await this.sftp.list(dir);
    if (listing.truncated) {
      throw Object.assign(new Error(`A pasta ${displayName(dir)} tem itens demais para baixar de uma vez.`), { expected: true });
    }
    for (const e of listing.entries) {
      const relPath = [...rel, e.name];
      const shown = relPath.join('/');
      const check = checkLocalName(e.name);
      if (!check.ok) {
        skipped.push({ name: shown, reason: `nome inseguro: ${check.reason}` });
      } else if (e.symlink) {
        skipped.push({ name: shown, reason: 'link simbólico não seguido' });
      } else if (e.type === 'dir') {
        if (depth >= this.limits.maxDepth) {
          skipped.push({ name: shown, reason: `mais de ${this.limits.maxDepth} níveis de pasta` });
          continue;
        }
        dirs.push(relPath);
        await this._walkRemote(joinRemote(listing.path, e.name), relPath, depth + 1, files, dirs, skipped);
      } else if (e.type === 'file') {
        files.push({ remote: joinRemote(listing.path, e.name), rel: relPath, size: e.size });
        if (files.length > this.limits.maxFiles) {
          throw Object.assign(new Error(`Mais de ${this.limits.maxFiles} arquivos. Baixe subpastas separadamente.`), { expected: true });
        }
      } else {
        skipped.push({ name: shown, reason: 'não é arquivo comum' });
      }
    }
  }

  // ------------------------------------------------------------ controle

  cancel(id) {
    const item = this.items.get(Number(id));
    if (!item || FINAL.has(item.status)) return false;
    if (item.status === 'queued') {
      this._finish(item, 'cancelled', null);
      return true;
    }
    item.cancelRequested = true;
    if (item.serviceId !== null) this.sftp.cancel(item.serviceId);
    return true;
  }

  cancelAll(direction = null) {
    let n = 0;
    for (const item of this.items.values()) {
      if ((!direction || item.direction === direction) && this.cancel(item.id)) n++;
    }
    return n;
  }

  clearFinished(direction = null) {
    for (const [id, item] of this.items) {
      if (FINAL.has(item.status) && (!direction || item.direction === direction)) {
        this.items.delete(id);
      }
    }
    this.emit('cleared', { direction });
  }

  list() {
    return [...this.items.values()].map((i) => this._info(i));
  }

  // ------------------------------------------------------------ execução

  _pump() {
    clearTimeout(this.retryTimer);
    for (const item of this.items.values()) {
      if (this.running >= this.concurrency) return;
      if (item.status === 'queued') {
        this.running++;
        item.counted = true;
        item.status = 'starting';
        this._start(item).catch((err) => {
          this._release(item);
          if (err && err.code === 'BUSY' && item.status === 'starting') {
            // Limite do serviço ocupado por transferências fora da fila
            // ("Baixar como..."): volta para a fila e tenta de novo.
            item.status = 'queued';
            this.retryTimer = setTimeout(() => this._pump(), 500);
            return;
          }
          this._finish(item, err && err.cancelled ? 'cancelled' : 'error', err ? err.message : 'erro');
          this._pump();
        });
      }
    }
  }

  async _start(item) {
    const batch = this.batches.get(item.batchId);
    let info;

    if (item.direction === 'download') {
      let target = item.fixedLocalPath || (await this.localFiles.destination(item.localDir, item.rel));
      if (!item.fixedLocalPath && fs.existsSync(target)) {
        const action = await this._conflict(batch, item, 'nesta máquina', target);
        if (action === 'skip') return this._skipConflict(item);
        if (action === 'rename') {
          const dir = path.dirname(target);
          target = path.join(dir, nextFreeName(path.basename(target), (n) => fs.existsSync(path.join(dir, n))));
        }
      }
      item.localPath = target;
      if (FINAL.has(item.status)) return undefined;
      if (item.cancelRequested) throw Object.assign(new Error('Cancelado.'), { cancelled: true });
      info = await this.sftp.download(item.remotePath, target);
    } else {
      let remoteName = item.name;
      let overwrite = false;
      const remoteTarget = joinRemote(item.remoteDir, remoteName);
      if (await this.sftp.exists(remoteTarget)) {
        const action = await this._conflict(batch, item, 'no servidor', remoteTarget);
        if (action === 'skip') return this._skipConflict(item);
        if (action === 'overwrite') overwrite = true;
        if (action === 'rename') {
          const taken = new Set((await this.sftp.list(item.remoteDir)).entries.map((e) => e.name));
          remoteName = nextFreeName(remoteName, (n) => taken.has(n));
        }
      }
      item.remotePath = joinRemote(item.remoteDir, remoteName);
      if (FINAL.has(item.status)) return undefined;
      if (item.cancelRequested) throw Object.assign(new Error('Cancelado.'), { cancelled: true });
      info = await this.sftp.upload(item.localPath, item.remoteDir, { overwrite, remoteName });
    }

    item.serviceId = info.id;
    item.status = 'running';
    item.startedAt = Date.now();
    this.byServiceId.set(info.id, item);
    this._emitItem(item);
  }

  /** Libera a vaga de concorrência do item, uma única vez. */
  _release(item) {
    if (item.counted) {
      item.counted = false;
      this.running--;
    }
  }

  _skipConflict(item) {
    this._release(item);
    this._finish(item, 'skipped', 'já existia no destino (pulado)');
    this._pump();
  }

  async _conflict(batch, item, where, target) {
    if (batch.policy) return batch.policy;
    const decision = await this.resolveConflict({
      direction: item.direction,
      name: displayName(item.rel ? item.rel.join('/') : item.name),
      where,
      target: item.direction === 'download' ? target : displayName(target),
    });
    const action = decision && decision.action;
    if (!['overwrite', 'rename', 'skip'].includes(action)) {
      // Cancelar a decisão cancela o resto deste lote.
      for (const other of this.items.values()) {
        if (other.batchId === batch.id && other !== item && other.status === 'queued') {
          this._finish(other, 'cancelled', null);
        }
      }
      throw Object.assign(new Error('Cancelado.'), { cancelled: true });
    }
    if (decision.applyToAll) batch.policy = action;
    this._log('info', `Conflito em ${displayName(item.name)}: ${{ overwrite: 'substituído', rename: 'mantidos os dois', skip: 'pulado' }[action]}${decision.applyToAll ? ' (e nos demais deste lote)' : ''}`);
    return action;
  }

  _onServiceUpdate(t) {
    const item = this.byServiceId.get(t.id);
    if (!item) return;
    item.transferred = t.transferred;
    if (t.status === 'running') {
      this._emitItem(item);
      return;
    }
    this.byServiceId.delete(t.id);
    this._release(item);
    const status = t.status === 'done' ? 'done' : t.status === 'cancelled' ? 'cancelled' : 'error';
    this._finish(item, status, status === 'error' ? t.error : null);
    this._pump();
  }

  _sessionEnded() {
    clearTimeout(this.retryTimer);
    for (const item of this.items.values()) {
      if (item.status === 'queued' || item.status === 'starting') {
        this._release(item);
        this._finish(item, 'error', 'A sessão SSH foi encerrada.');
      }
    }
    // As que estavam em andamento terminam pelo evento do serviço, que as aborta.
  }

  _finish(item, status, error) {
    if (FINAL.has(item.status)) return;
    item.status = status;
    item.error = error;
    item.finishedAt = Date.now();
    this._emitItem(item);

    const who = item.direction === 'download' ? 'Download' : 'Upload';
    if (status === 'done') {
      const secs = item.startedAt ? ((item.finishedAt - item.startedAt) / 1000).toFixed(1) : '0';
      this._log('info', `${who} concluído: ${displayName(item.name)} (${formatBytes(item.size)} em ${secs} s)`);
    } else if (status === 'error') {
      this._log('error', `${who} falhou: ${displayName(item.name)} — ${error}`);
    } else if (status === 'cancelled') {
      this._log('warn', `${who} cancelado: ${displayName(item.name)}`);
    }
    this._prune();
  }

  _prune() {
    const finished = [...this.items.values()].filter((i) => FINAL.has(i.status));
    for (const item of finished.slice(0, Math.max(0, finished.length - this.limits.keepFinished))) {
      this.items.delete(item.id);
    }
  }

  // ------------------------------------------------------------ lotes

  _newBatch(direction, destination) {
    const batch = { id: this.nextBatch++, direction, destination, policy: null };
    this.batches.set(batch.id, batch);
    return batch;
  }

  _label(names) {
    return names.length === 1 ? displayName(names[0]) : `${names.length} itens`;
  }

  async _confirm(batch, { recursive, files, skipped, destination, label }) {
    const total = files.reduce((n, f) => n + f.size, 0);
    batch.summary = { files: files.length, bytes: total, skipped: skipped.length };
    // Pasta inteira: confirma quando há o que pular ou quando é grande.
    // Arquivos soltos arrastados de um painel para o outro vão direto.
    if (!recursive || (skipped.length === 0 && files.length <= this.limits.confirmAbove)) {
      return true;
    }
    return this.confirmBatch({
      direction: batch.direction,
      label,
      files: files.length,
      bytes: total,
      destination,
      skipped: skipped.length,
      skippedSample: skipped.slice(0, 10).map((s) => ({ name: displayName(s.name), reason: s.reason })),
    });
  }

  _cancelBatch(batch) {
    this._log('warn', `${batch.direction === 'download' ? 'Download' : 'Upload'} cancelado antes de começar.`);
    return { ...this._batchInfo(batch), cancelled: true };
  }

  _failBatch(batch, message) {
    return { ...this._batchInfo(batch), error: message };
  }

  _batchInfo(batch) {
    return { id: batch.id, direction: batch.direction, ...(batch.summary || {}) };
  }

  _addItem(batch, fields) {
    const item = {
      id: this.nextItem++,
      batchId: batch.id,
      status: 'queued',
      transferred: 0,
      error: null,
      serviceId: null,
      counted: false,
      cancelRequested: false,
      startedAt: null,
      finishedAt: null,
      ...fields,
    };
    this.items.set(item.id, item);
    this._emitItem(item);
    return item;
  }

  _addSkipped(batch, direction, skipped) {
    for (const s of skipped.slice(0, this.limits.maxSkippedItems)) {
      const item = this._addItem(batch, { direction, name: s.name, size: 0 });
      this._finish(item, 'skipped', s.reason);
    }
    for (const s of skipped) {
      this._log('warn', `Pulado: ${displayName(s.name)} — ${s.reason}`);
    }
  }

  _logBatch(batch, files, skipped) {
    const total = files.reduce((n, f) => n + f.size, 0);
    const verb = batch.direction === 'download' ? 'Download' : 'Upload';
    this._log('info', `${verb} na fila: ${files.length} arquivo(s), ${formatBytes(total)} → ${displayName(batch.destination)}${skipped.length ? ` (${skipped.length} pulado(s))` : ''}`);
  }

  // ------------------------------------------------------------ eventos

  _emitItem(item) {
    this.emit('item', this._info(item));
  }

  _log(level, message) {
    this.emit('log', { time: Date.now(), level, message });
  }

  _info(item) {
    return {
      id: item.id,
      batchId: item.batchId,
      direction: item.direction,
      name: displayName(item.rel ? item.rel.join('/') : item.name),
      localPath: item.localPath || (item.localDir ? path.join(item.localDir, ...(item.rel || [])) : null),
      remotePath: item.remotePath ? displayName(item.remotePath) : item.remoteDir ? displayName(joinRemote(item.remoteDir, item.name)) : null,
      size: item.size,
      transferred: item.transferred,
      status: item.status === 'starting' ? 'queued' : item.status,
      error: item.error,
      startedAt: item.startedAt,
      finishedAt: item.finishedAt,
    };
  }
}

module.exports = { TransferQueue, formatBytes };
