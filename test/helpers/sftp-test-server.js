// Servidor SSH de teste com subsistema SFTP apoiado numa pasta real do disco.
//
// Implementa os pedidos do protocolo (RFC draft-ietf-secsh-filexfer-02) sobre
// `fs`, dentro de um diretório raiz: é um servidor de verdade, não um dublê de
// chamadas. Assim o teste exercita o caminho completo — handshake, autenticação,
// canal do subsistema, handles, offsets de leitura e escrita.
const fs = require('fs');
const path = require('path');
const { Server, utils } = require('ssh2');

const { OPEN_MODE, STATUS_CODE } = utils.sftp;

const USER = 'tester';
const PASS = 'senha-de-teste';

/** Traduz o erro do fs no código de status do SFTP. */
function statusFor(err) {
  switch (err && err.code) {
    case 'ENOENT':
      return STATUS_CODE.NO_SUCH_FILE;
    case 'EACCES':
    case 'EPERM':
      return STATUS_CODE.PERMISSION_DENIED;
    default:
      return STATUS_CODE.FAILURE;
  }
}

function toAttrs(st) {
  return {
    mode: st.mode,
    uid: st.uid,
    gid: st.gid,
    size: st.size,
    atime: Math.floor(st.atimeMs / 1000),
    mtime: Math.floor(st.mtimeMs / 1000),
  };
}

/**
 * @param {object} opts
 * @param {string} opts.root - Pasta local que o servidor expõe como "/"
 * @param {boolean} [opts.allowSftp=true] - Se falso, recusa o subsistema sftp
 *        (como um sshd sem `Subsystem sftp`).
 * @param {(op:string, p:string)=>number|null} [opts.deny] - Devolve um código
 *        de status para forçar a recusa de uma operação, ou null para permitir.
 * @param {Object<string, {name:string, type:'file'|'dir'|'link', size?:number}[]>} [opts.extraEntries]
 *        Entradas que aparecem na listagem de uma pasta remota sem existir no
 *        disco. Simula um servidor malicioso com nomes que o Windows nem
 *        deixaria criar (CON, a:b, ../x) e links, sem depender do SO.
 */
function createSftpServer({ root, allowSftp = true, deny = () => null, extraEntries = {} }) {
  const virtualAttrs = (v) => {
    const typeBits = v.type === 'dir' ? 0o040000 : v.type === 'link' ? 0o120000 : 0o100000;
    const now = Math.floor(Date.now() / 1000);
    return { mode: typeBits | 0o644, uid: 0, gid: 0, size: v.size || 0, atime: now, mtime: now };
  };
  const findVirtual = (remote) => {
    const normalized = path.posix.normalize(remote.startsWith('/') ? remote : `/${remote}`);
    const list = extraEntries[path.posix.dirname(normalized)] || [];
    return list.find((v) => v.name === path.posix.basename(normalized)) || null;
  };
  const hostKey = utils.generateKeyPairSync('ed25519').private;

  // O caminho de rede é sempre POSIX; o do disco depende do SO.
  const toLocal = (remote) => {
    const normalized = path.posix.normalize(remote.startsWith('/') ? remote : `/${remote}`);
    const relative = normalized.replace(/^\/+/, '');
    return relative ? path.join(root, relative) : root;
  };

  const server = new Server({ hostKeys: [hostKey] }, (conn) => {
    conn.on('error', () => {});

    conn.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.username === USER && ctx.password === PASS) {
        ctx.accept();
      } else {
        ctx.reject(['password']);
      }
    });

    conn.on('ready', () => {
      conn.on('session', (accept) => {
        const session = accept();

        session.on('pty', (acceptPty) => acceptPty && acceptPty());
        session.on('window-change', (acceptWc) => acceptWc && acceptWc());
        session.on('shell', (acceptShell) => {
          const stream = acceptShell();
          stream.write('$ ');
          stream.on('data', () => {});
        });

        session.on('sftp', (acceptSftp, rejectSftp) => {
          if (!allowSftp) {
            rejectSftp();
            return;
          }
          attachSftp(acceptSftp());
        });
      });
    });
  });

  function attachSftp(sftp) {
    let nextHandle = 0;
    /** @type {Map<number, object>} */
    const handles = new Map();

    const makeHandle = (state) => {
      const id = nextHandle++;
      handles.set(id, state);
      const buf = Buffer.alloc(4);
      buf.writeUInt32BE(id, 0);
      return buf;
    };
    const stateOf = (handle) => {
      if (!Buffer.isBuffer(handle) || handle.length !== 4) {
        return null;
      }
      return handles.get(handle.readUInt32BE(0)) || null;
    };

    /** Aplica a recusa configurada pelo teste; true se já respondeu. */
    const denied = (reqId, op, p) => {
      const code = deny(op, p);
      if (code === null || code === undefined) {
        return false;
      }
      sftp.status(reqId, code);
      return true;
    };

    sftp.on('error', () => {});

    sftp.on('REALPATH', (reqId, remote) => {
      if (denied(reqId, 'REALPATH', remote)) return;
      // "." é a pasta inicial do usuário; aqui, a raiz exposta.
      const normalized = remote === '.' || remote === '' ? '/' : path.posix.normalize(remote);
      sftp.name(reqId, [{ filename: normalized, longname: normalized, attrs: {} }]);
    });

    sftp.on('OPENDIR', (reqId, remote) => {
      if (denied(reqId, 'OPENDIR', remote)) return;
      const local = toLocal(remote);
      fs.readdir(local, { withFileTypes: true }, (err, entries) => {
        if (err) {
          sftp.status(reqId, statusFor(err));
          return;
        }
        const remoteDir = path.posix.normalize(remote.startsWith('/') ? remote : `/${remote}`);
        sftp.handle(reqId, makeHandle({ type: 'dir', local, entries, sent: false, remoteDir }));
      });
    });

    sftp.on('READDIR', (reqId, handle) => {
      const state = stateOf(handle);
      if (!state || state.type !== 'dir') {
        sftp.status(reqId, STATUS_CODE.FAILURE);
        return;
      }
      // Um único lote e depois EOF, como um servidor pequeno faria.
      if (state.sent) {
        sftp.status(reqId, STATUS_CODE.EOF);
        return;
      }
      state.sent = true;

      const names = [];
      for (const entry of state.entries) {
        let st;
        try {
          st = fs.lstatSync(path.join(state.local, entry.name));
        } catch (_) {
          continue;
        }
        names.push({ filename: entry.name, longname: entry.name, attrs: toAttrs(st) });
      }
      for (const v of extraEntries[state.remoteDir] || []) {
        names.push({ filename: v.name, longname: v.name, attrs: virtualAttrs(v) });
      }
      sftp.name(reqId, names);
    });

    const statHandler = (event, follow) => {
      sftp.on(event, (reqId, remote) => {
        if (denied(reqId, event, remote)) return;
        const virtual = findVirtual(remote);
        if (virtual) {
          // Link virtual: o stat (que segue) falha, como um link quebrado.
          if (follow && virtual.type === 'link') {
            sftp.status(reqId, STATUS_CODE.NO_SUCH_FILE);
          } else {
            sftp.attrs(reqId, virtualAttrs(virtual));
          }
          return;
        }
        const fn = follow ? fs.stat : fs.lstat;
        fn(toLocal(remote), (err, st) => {
          if (err) {
            sftp.status(reqId, statusFor(err));
            return;
          }
          sftp.attrs(reqId, toAttrs(st));
        });
      });
    };
    statHandler('STAT', true);
    statHandler('LSTAT', false);

    sftp.on('FSTAT', (reqId, handle) => {
      const state = stateOf(handle);
      if (!state || state.type !== 'file') {
        sftp.status(reqId, STATUS_CODE.FAILURE);
        return;
      }
      fs.fstat(state.fd, (err, st) => {
        if (err) {
          sftp.status(reqId, statusFor(err));
          return;
        }
        sftp.attrs(reqId, toAttrs(st));
      });
    });

    sftp.on('OPEN', (reqId, remote, flags) => {
      if (denied(reqId, 'OPEN', remote)) return;

      let mode = 'r';
      if (flags & OPEN_MODE.WRITE) {
        if (flags & OPEN_MODE.EXCL) {
          mode = 'wx';
        } else if (flags & OPEN_MODE.APPEND) {
          mode = 'a';
        } else {
          mode = 'w';
        }
      }

      fs.open(toLocal(remote), mode, (err, fd) => {
        if (err) {
          // 'wx' com arquivo existente devolve EEXIST; o protocolo não tem
          // código próprio para isso, e o sshd responde FAILURE.
          sftp.status(reqId, err.code === 'EEXIST' ? STATUS_CODE.FAILURE : statusFor(err));
          return;
        }
        sftp.handle(reqId, makeHandle({ type: 'file', fd, local: toLocal(remote) }));
      });
    });

    sftp.on('READ', (reqId, handle, offset, length) => {
      const state = stateOf(handle);
      if (!state || state.type !== 'file') {
        sftp.status(reqId, STATUS_CODE.FAILURE);
        return;
      }
      const buf = Buffer.alloc(length);
      fs.read(state.fd, buf, 0, length, offset, (err, bytesRead) => {
        if (err) {
          sftp.status(reqId, statusFor(err));
          return;
        }
        if (bytesRead === 0) {
          sftp.status(reqId, STATUS_CODE.EOF);
          return;
        }
        sftp.data(reqId, buf.subarray(0, bytesRead));
      });
    });

    sftp.on('WRITE', (reqId, handle, offset, data) => {
      const state = stateOf(handle);
      if (!state || state.type !== 'file') {
        sftp.status(reqId, STATUS_CODE.FAILURE);
        return;
      }
      fs.write(state.fd, data, 0, data.length, offset, (err) => {
        sftp.status(reqId, err ? statusFor(err) : STATUS_CODE.OK);
      });
    });

    sftp.on('CLOSE', (reqId, handle) => {
      if (!Buffer.isBuffer(handle) || handle.length !== 4) {
        sftp.status(reqId, STATUS_CODE.FAILURE);
        return;
      }
      const id = handle.readUInt32BE(0);
      const state = handles.get(id);
      if (!state) {
        sftp.status(reqId, STATUS_CODE.FAILURE);
        return;
      }
      handles.delete(id);
      if (state.type === 'file') {
        fs.close(state.fd, (err) => sftp.status(reqId, err ? statusFor(err) : STATUS_CODE.OK));
        return;
      }
      sftp.status(reqId, STATUS_CODE.OK);
    });

    const simple = (event, run) => {
      sftp.on(event, (reqId, ...args) => {
        if (denied(reqId, event, args[0])) return;
        run(...args.map((a) => (typeof a === 'string' ? toLocal(a) : a)))
          .then(() => sftp.status(reqId, STATUS_CODE.OK))
          .catch((err) => sftp.status(reqId, statusFor(err)));
      });
    };
    simple('MKDIR', (local) => fs.promises.mkdir(local));
    simple('RMDIR', (local) => fs.promises.rmdir(local));
    simple('REMOVE', (local) => fs.promises.unlink(local));
    simple('RENAME', (from, to) => fs.promises.rename(from, to));
    simple('SETSTAT', () => Promise.resolve());
    simple('FSETSTAT', () => Promise.resolve());
  }

  return server;
}

module.exports = { createSftpServer, USER, PASS };
