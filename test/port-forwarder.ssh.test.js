// Teste de integração: túnel de ponta a ponta sobre SSH de verdade.
//
// Sobe um servidor SSH em memória (ssh2.Server) que aceita canais
// direct-tcpip, conecta nele com o SshService real — handshake, verificação
// de host e autenticação incluídos — e passa tráfego pelo túnel. Sem Docker e
// sem rede externa: tudo em 127.0.0.1.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { Server, utils } = require('ssh2');

const base = path.join(__dirname, '..', 'src', 'main');
const { SshService } = require(path.join(base, 'ssh-service'));
const { KnownHostsStore } = require(path.join(base, 'known-hosts'));
const { PortForwarder } = require(path.join(base, 'port-forwarder'));

const USER = 'tester';
const PASS = 'senha-de-teste';

let passed = 0;
function ok(name) {
  passed++;
  console.log(`  ok  ${name}`);
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function roundTrip(port, payload) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1');
    const chunks = [];
    s.on('data', (c) => chunks.push(c));
    s.on('end', () => resolve(Buffer.concat(chunks)));
    s.on('error', reject);
    s.end(payload);
  });
}

function expectClosedByTunnel(port) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    s.on('error', () => {});
    s.on('close', resolve);
    s.write('ping');
  });
}

function waitFor(emitter, event, predicate = () => true) {
  return new Promise((resolve) => {
    const handler = (payload) => {
      if (predicate(payload)) {
        emitter.removeListener(event, handler);
        resolve(payload);
      }
    };
    emitter.on(event, handler);
  });
}

/**
 * Servidor SSH mínimo: autenticação por senha, shell que só imprime um prompt
 * e, se `allowForwarding`, canais direct-tcpip que conectam no destino pedido
 * — como o sshd faz com AllowTcpForwarding yes.
 */
function startSshServer({ allowForwarding }) {
  const hostKey = utils.generateKeyPairSync('ed25519').private;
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
      });

      if (allowForwarding) {
        // Como o sshd: conecta no destino ANTES de confirmar o canal. Se o
        // destino recusar, o canal é recusado com CONNECT_FAILED.
        conn.on('tcpip', (accept, reject, info) => {
          const upstream = net.connect(info.destPort, info.destIP);
          upstream.once('error', () => reject());
          upstream.once('connect', () => {
            const channel = accept();
            upstream.removeAllListeners('error');
            upstream.on('error', () => channel.destroy());
            channel.on('error', () => upstream.destroy());
            channel.pipe(upstream).pipe(channel);
          });
        });
      }
      // Sem listener de 'tcpip', o ssh2 recusa com ADMINISTRATIVELY_PROHIBITED,
      // o mesmo código que o sshd usa com AllowTcpForwarding no.
    });
  });
  return server;
}

/** Conecta o SshService real e espera a sessão de terminal ficar ativa. */
async function connectService(sshPort) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-'));
  const forwarder = new PortForwarder();
  const service = new SshService(new KnownHostsStore(path.join(dir, 'known-hosts.json')), forwarder);

  // Primeira conexão: aceita a chave do host (o usuário clicaria em "Aceitar").
  service.on('host-key-prompt', () => service.resolveHostKeyPrompt(true));
  service.on('error', (e) => { throw new Error(`erro SSH inesperado: ${e.stage}: ${e.error}`); });

  const connected = waitFor(service, 'status', (s) => s.status === 'connected');
  service.connect({ host: '127.0.0.1', port: sshPort, username: USER, password: PASS, cols: 80, rows: 24 });
  await connected;
  return { service, forwarder };
}

(async () => {
  // O "banco" do outro lado do túnel: um servidor de eco.
  const echo = net.createServer((s) => {
    s.on('error', () => {});
    s.pipe(s);
  });
  const echoPort = await listen(echo);

  // --- servidor que permite forwarding ------------------------------------
  const ssh = startSshServer({ allowForwarding: true });
  const sshPort = await listen(ssh);
  const { service, forwarder } = await connectService(sshPort);

  assert.ok(forwarder.client, 'forwarder recebeu o cliente apos autenticacao');
  ok('SshService autentica e entrega a sessao ao forwarder');

  const localPort = await freePort();
  const opened = waitFor(forwarder, 'tunnel-opened');
  await forwarder.start({ localPort, remoteHost: '127.0.0.1', remotePort: echoPort });
  assert.strictEqual((await opened).localPort, localPort);

  const reply = await roundTrip(localPort, 'SELECT now();');
  assert.strictEqual(reply.toString(), 'SELECT now();');
  ok('dados atravessam um canal direct-tcpip real');

  const big = crypto.randomBytes(4 * 1024 * 1024);
  const back = await roundTrip(localPort, big);
  const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
  assert.strictEqual(sha(back), sha(big));
  ok('4 MiB pelo SSH real, sha256 confere (janela de fluxo do protocolo)');

  const many = await Promise.all(
    Array.from({ length: 8 }, (_, i) => roundTrip(localPort, `pool-${i}`))
  );
  many.forEach((r, i) => assert.strictEqual(r.toString(), `pool-${i}`));
  ok('8 conexoes simultaneas multiplexadas na mesma sessao SSH');

  // Destino sem nada escutando: o servidor recusa o canal.
  const deadPort = await freePort();
  const deadTunnelPort = await freePort();
  await forwarder.start({ localPort: deadTunnelPort, remoteHost: '127.0.0.1', remotePort: deadPort });
  const connectFailed = waitFor(forwarder, 'tunnel-error');
  await expectClosedByTunnel(deadTunnelPort);
  assert.match((await connectFailed).message, new RegExp(`não conseguiu conectar em 127\\.0\\.0\\.1:${deadPort}`));
  ok('destino parado -> CONNECT_FAILED com mensagem clara, tunel segue aberto');
  assert.strictEqual(forwarder.list().length, 2);

  // Desconectar fecha os túneis e libera as portas.
  const closedAll = Promise.all([
    waitFor(forwarder, 'tunnel-closed'),
    waitFor(forwarder, 'tunnel-closed'),
  ]);
  service.disconnect();
  await closedAll;
  assert.strictEqual(forwarder.list().length, 0);
  for (const p of [localPort, deadTunnelPort]) {
    const s = net.createServer();
    await new Promise((resolve, reject) => {
      s.once('error', reject);
      s.listen(p, '127.0.0.1', resolve);
    });
    s.close();
  }
  ok('desconectar fecha todos os tuneis e libera as portas');

  // --- servidor caiu: os túneis também caem --------------------------------
  {
    const { service: s2, forwarder: f2 } = await connectService(sshPort);
    const p = await freePort();
    await f2.start({ localPort: p, remoteHost: '127.0.0.1', remotePort: echoPort });
    s2.removeAllListeners('error');
    s2.on('error', () => {});

    const closed = waitFor(f2, 'tunnel-closed');
    // Simula a rede caindo: o socket TCP da sessão é destruído sem o
    // usuário clicar em Desconectar. (_sock é interno do ssh2; aceitável
    // num teste, nunca no código do app.)
    s2.client._sock.destroy();
    await closed;
    assert.strictEqual(f2.list().length, 0);
    ok('queda da conexao SSH fecha os tuneis sem acao do usuario');
  }
  ssh.close();

  // --- servidor que proíbe forwarding --------------------------------------
  const sshNoFwd = startSshServer({ allowForwarding: false });
  const noFwdPort = await listen(sshNoFwd);
  const { service: s3, forwarder: f3 } = await connectService(noFwdPort);
  const p3 = await freePort();
  await f3.start({ localPort: p3, remoteHost: '127.0.0.1', remotePort: echoPort });
  const prohibited = waitFor(f3, 'tunnel-error');
  await expectClosedByTunnel(p3);
  assert.match((await prohibited).message, /AllowTcpForwarding/);
  ok('servidor sem forwarding -> ADMINISTRATIVELY_PROHIBITED explicado');
  s3.disconnect();
  sshNoFwd.close();

  echo.close();
  console.log(`\n${passed} grupos de teste passaram.`);
  // O servidor SSH de teste pode manter timers de keepalive; encerra limpo.
  setTimeout(() => process.exit(0), 50);
})().catch((err) => {
  console.error('\nFALHOU:', err);
  process.exit(1);
});
