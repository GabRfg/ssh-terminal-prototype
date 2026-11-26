/**
 * local-files.js - O painel "Arquivos locais", com acesso limitado a pastas
 * que o usuário autorizou.
 *
 * Por que existe uma regra aqui: o painel duplo precisa listar, enviar e
 * receber arquivos desta máquina a partir da interface. Se o Renderer pudesse
 * apontar para qualquer caminho, um Renderer comprometido enviaria
 * C:\Users\<voce>\.ssh\id_ed25519 para o servidor, ou gravaria um .bat na
 * pasta Inicializar do Windows.
 *
 * Então o acesso funciona como uma permissão por pasta:
 *   - Só pastas escolhidas pelo usuário num DIÁLOGO NATIVO viram "pastas
 *     autorizadas". O Renderer não consegue autorizar pasta nenhuma sozinho.
 *   - Todo caminho que chega do Renderer precisa estar dentro de uma delas —
 *     conferido pelo caminho escrito E pelo caminho real (realpath), porque
 *     uma junction do Windows dentro da pasta pode apontar para fora.
 *   - Locais sensíveis ficam bloqueados mesmo dentro de uma pasta autorizada:
 *     .ssh, .aws, AppData (que contém a pasta Inicializar) e afins.
 *   - Links simbólicos e junctions aparecem na lista, mas não são seguidos.
 *
 * Sem dependência do Electron: o diálogo e a lixeira são do main.js.
 */
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { checkLocalName, isSameOrWithin } = require('./file-names');

const MAX_ENTRIES = 5000;
const MAX_ROOTS = 20;

// Bloqueados em qualquer nível dentro de uma pasta autorizada. Comparação sem
// diferenciar maiúsculas.
const PROTECTED_NAMES = new Set([
  '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.password-store',
  'appdata', // inclui ...\AppData\Roaming\Microsoft\Windows\Start Menu\Programs\Startup
  '.git-credentials', '.netrc', '_netrc', '.pgpass', '.npmrc', '.pypirc',
]);

// Pastas de sistema bloqueadas logo abaixo da raiz do disco (C:\Windows...).
// Só nesse nível: uma pasta "Windows" dentro de um projeto é só um nome.
const PROTECTED_TOP = new Set(['windows', 'program files', 'program files (x86)', 'programdata', 'system volume information', '$recycle.bin', 'recovery', 'etc', 'bin', 'sbin', 'usr', 'boot', 'dev', 'proc', 'sys']);

function fail(message, code) {
  const err = new Error(message);
  err.code = code;
  err.expected = true;
  return err;
}

class LocalFiles {
  /**
   * @param {object} options
   * @param {string} options.storePath - JSON com as pastas autorizadas
   * @param {string} [options.platform]
   */
  constructor({ storePath, platform = process.platform }) {
    this.storePath = storePath;
    this.platform = platform;
    this.pathApi = platform === 'win32' ? path.win32 : path.posix;
    /** @type {string[]} caminhos reais (realpath) */
    this.roots = [];
    this.loaded = false;
  }

  // ------------------------------------------------------------ pastas autorizadas

  async load() {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = JSON.parse(await fsp.readFile(this.storePath, 'utf-8'));
      const list = Array.isArray(raw.roots) ? raw.roots : [];
      for (const p of list.slice(0, MAX_ROOTS)) {
        try {
          // Revalida na leitura: o arquivo pode ter sido editado à mão.
          this.roots.push(await this._validateRoot(p));
        } catch (_) {
          // pasta apagada ou que deixou de ser válida: ignorada
        }
      }
    } catch (_) {
      this.roots = [];
    }
  }

  async _save() {
    await fsp.mkdir(path.dirname(this.storePath), { recursive: true });
    const tmp = `${this.storePath}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify({ version: 1, roots: this.roots }, null, 2), { mode: 0o600 });
    await fsp.rename(tmp, this.storePath);
  }

  /** Os segmentos de `abs` tocam em algum local protegido? */
  protectedReason(abs) {
    const api = this.pathApi;
    const parsed = api.parse(api.resolve(abs));
    const rel = api.resolve(abs).slice(parsed.root.length);
    const parts = rel.split(api.sep).filter(Boolean);

    if (parts.length > 0 && PROTECTED_TOP.has(parts[0].toLowerCase())) {
      return `pasta de sistema (${parts[0]})`;
    }
    const hit = parts.find((p) => PROTECTED_NAMES.has(p.toLowerCase()));
    return hit ? `local protegido (${hit}): guarda credenciais ou arquivos do sistema` : null;
  }

  async _validateRoot(input) {
    const api = this.pathApi;
    if (typeof input !== 'string' || input.includes('\0') || !api.isAbsolute(input)) {
      throw fail('Pasta inválida.', 'INVALID_PATH');
    }
    let real;
    try {
      real = await fsp.realpath(input);
    } catch (_) {
      throw fail('A pasta não existe.', 'NOT_FOUND');
    }
    const st = await fsp.stat(real);
    if (!st.isDirectory()) {
      throw fail('Escolha uma pasta, não um arquivo.', 'NOT_A_DIR');
    }
    if (api.parse(real).root === real || api.parse(real).root === real + api.sep) {
      throw fail('Não é possível autorizar a raiz do disco inteira. Escolha uma pasta.', 'TOO_BROAD');
    }
    const reason = this.protectedReason(real);
    if (reason) {
      throw fail(`Esta pasta não pode ser autorizada: ${reason}.`, 'PROTECTED');
    }
    return real;
  }

  /** Chamado SÓ pelo main.js, com um caminho vindo do diálogo nativo. */
  async addRoot(dialogPath) {
    await this.load();
    const real = await this._validateRoot(dialogPath);
    const already = this.roots.find((r) => isSameOrWithin(r, real, this.platform) && isSameOrWithin(real, r, this.platform));
    if (!already) {
      if (this.roots.length >= MAX_ROOTS) {
        throw fail(`Limite de ${MAX_ROOTS} pastas autorizadas. Remova uma antes.`, 'LIMIT');
      }
      this.roots.push(real);
      await this._save();
    }
    return real;
  }

  async removeRoot(rootPath) {
    await this.load();
    const before = this.roots.length;
    this.roots = this.roots.filter((r) => !(isSameOrWithin(r, rootPath, this.platform) && isSameOrWithin(rootPath, r, this.platform)));
    if (this.roots.length !== before) await this._save();
    return before !== this.roots.length;
  }

  async listRoots() {
    await this.load();
    return [...this.roots];
  }

  // ------------------------------------------------------------ resolução

  /**
   * Confere um caminho vindo do Renderer. Devolve o caminho absoluto e a
   * pasta autorizada que o contém, ou lança erro.
   *
   * @param {string} input
   * @param {{ mustExist?: boolean }} [options]
   */
  async resolve(input, { mustExist = true } = {}) {
    await this.load();
    const api = this.pathApi;
    if (typeof input !== 'string' || input.length === 0 || input.length > 4096 || input.includes('\0') || !api.isAbsolute(input)) {
      throw fail('Caminho local inválido.', 'INVALID_PATH');
    }
    const abs = api.resolve(input);
    const root = this.roots.find((r) => isSameOrWithin(r, abs, this.platform));
    if (!root) {
      throw fail('Este caminho está fora das pastas autorizadas. Use "Abrir pasta..." para autorizar outra pasta.', 'OUTSIDE_ROOTS');
    }

    const reason = this.protectedReason(abs);
    if (reason) {
      throw fail(`Acesso bloqueado: ${reason}.`, 'PROTECTED');
    }

    if (mustExist) {
      // Segunda checagem, pelo caminho REAL: uma junction ou symlink no meio
      // do caminho pode levar para fora da pasta autorizada.
      let real;
      try {
        real = await fsp.realpath(abs);
      } catch (_) {
        throw fail('O caminho não existe.', 'NOT_FOUND');
      }
      if (!isSameOrWithin(root, real, this.platform) || this.protectedReason(real)) {
        throw fail('O caminho passa por um link que leva para fora da pasta autorizada.', 'OUTSIDE_ROOTS');
      }
    }
    return { abs, root };
  }

  // ------------------------------------------------------------ operações

  /** Lista uma pasta dentro de uma pasta autorizada. */
  async list(dirInput) {
    const { abs, root } = await this.resolve(dirInput);
    const st = await fsp.stat(abs);
    if (!st.isDirectory()) {
      throw fail('Não é uma pasta.', 'NOT_A_DIR');
    }

    let dirents;
    try {
      dirents = await fsp.readdir(abs, { withFileTypes: true });
    } catch (err) {
      throw fail(err.code === 'EACCES' || err.code === 'EPERM' ? 'Sem permissão para ler esta pasta.' : `Não foi possível ler a pasta: ${err.message}`, 'READ_ERROR');
    }

    const truncated = dirents.length > MAX_ENTRIES;
    const entries = [];
    for (const d of dirents.slice(0, MAX_ENTRIES)) {
      const full = this.pathApi.join(abs, d.name);
      let lst;
      try {
        // lstat: no Windows, junctions aparecem como link aqui.
        lst = await fsp.lstat(full);
      } catch (_) {
        continue; // arquivo de sistema inacessível (pagefile, etc.)
      }
      const type = lst.isSymbolicLink() ? 'link' : lst.isDirectory() ? 'dir' : lst.isFile() ? 'file' : 'other';
      const protectedReason = PROTECTED_NAMES.has(d.name.toLowerCase()) ? 'local protegido (credenciais ou sistema)' : null;
      entries.push({
        name: d.name,
        type,
        size: type === 'file' ? lst.size : 0,
        mtimeMs: lst.mtimeMs,
        readOnly: (lst.mode & 0o200) === 0,
        hidden: d.name.startsWith('.'),
        blocked: protectedReason,
      });
    }

    entries.sort((a, b) => (a.type === 'dir' ? 0 : 1) - (b.type === 'dir' ? 0 : 1) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

    const parentAbs = this.pathApi.dirname(abs);
    const sameAsRoot = !isSameOrWithin(root, parentAbs, this.platform) || parentAbs === abs;
    return {
      path: abs,
      root,
      parent: sameAsRoot ? null : parentAbs,
      entries,
      truncated,
    };
  }

  /** Arquivo comum (não link) pronto para ser enviado. */
  async fileForUpload(input) {
    const { abs } = await this.resolve(input);
    const st = await fsp.lstat(abs);
    if (st.isSymbolicLink()) throw fail('Links e junctions não são enviados.', 'LINK');
    if (!st.isFile() && !st.isDirectory()) throw fail('Não é um arquivo comum.', 'NOT_A_FILE');
    return { abs, type: st.isDirectory() ? 'dir' : 'file', size: st.isFile() ? st.size : 0 };
  }

  /**
   * Percorre uma pasta para envio. Não segue links nem junctions, pula locais
   * protegidos e devolve o que pulou com o motivo.
   */
  async walk(dirAbs, { maxFiles = 10000, maxDepth = 32 } = {}) {
    const files = [];
    const dirs = [];
    const skipped = [];
    const api = this.pathApi;

    const visit = async (abs, rel, depth) => {
      const names = await fsp.readdir(abs);
      for (const name of names) {
        const full = api.join(abs, name);
        const relPath = [...rel, name];
        if (PROTECTED_NAMES.has(name.toLowerCase())) {
          skipped.push({ name: relPath.join('/'), reason: 'local protegido (credenciais ou sistema)' });
          continue;
        }
        const st = await fsp.lstat(full);
        if (st.isSymbolicLink()) {
          skipped.push({ name: relPath.join('/'), reason: 'link ou junction não seguido' });
        } else if (st.isDirectory()) {
          if (depth >= maxDepth) {
            skipped.push({ name: relPath.join('/'), reason: `mais de ${maxDepth} níveis de pasta` });
            continue;
          }
          dirs.push(relPath);
          await visit(full, relPath, depth + 1);
        } else if (st.isFile()) {
          files.push({ abs: full, rel: relPath, size: st.size });
          if (files.length > maxFiles) {
            throw fail(`A pasta tem mais de ${maxFiles} arquivos. Envie em partes.`, 'TOO_MANY');
          }
        } else {
          skipped.push({ name: relPath.join('/'), reason: 'não é arquivo comum' });
        }
      }
    };

    await visit(dirAbs, [], 1);
    return { files, dirs, skipped };
  }

  /**
   * Caminho de destino para gravar `names` (vindos do SERVIDOR) dentro de
   * `dirInput`. Cada nome passa pelas regras do Windows; o resultado é
   * conferido por contenção.
   */
  async destination(dirInput, names) {
    const { abs: dir, root } = await this.resolve(dirInput);
    for (const name of names) {
      const check = checkLocalName(name);
      if (!check.ok) throw fail(`Nome inseguro: ${check.reason}.`, 'UNSAFE_NAME');
      if (PROTECTED_NAMES.has(name.toLowerCase())) throw fail('Nome de local protegido.', 'PROTECTED');
    }
    const target = this.pathApi.resolve(dir, ...names);
    if (!isSameOrWithin(root, target, this.platform) || target === dir) {
      throw fail('O destino escaparia da pasta autorizada.', 'OUTSIDE_ROOTS');
    }
    return target;
  }

  async mkdir(dirInput, name) {
    const target = await this.destination(dirInput, [String(name).trim()]);
    if (fs.existsSync(target)) throw fail('Já existe um item com esse nome.', 'EXISTS');
    await fsp.mkdir(target);
    return target;
  }

  async rename(input, newName) {
    const { abs, root } = await this.resolve(input);
    if (abs === root) throw fail('Não é possível renomear a pasta autorizada.', 'INVALID_PATH');
    const target = await this.destination(this.pathApi.dirname(abs), [String(newName).trim()]);
    if (target === abs) return abs;
    if (fs.existsSync(target)) throw fail('Já existe um item com esse nome.', 'EXISTS');
    await fsp.rename(abs, target);
    return target;
  }

  /** Confere o que pode ir para a lixeira. A lixeira em si é do Electron. */
  async forRemoval(input) {
    const { abs, root } = await this.resolve(input);
    if (abs === root) throw fail('A pasta autorizada em si não pode ser apagada daqui.', 'INVALID_PATH');
    return abs;
  }

  /** Pasta inicial sugerida (só para mostrar no diálogo, não autoriza nada). */
  static defaultPickerPath() {
    return path.join(os.homedir(), 'Downloads');
  }
}

module.exports = { LocalFiles, PROTECTED_NAMES };
