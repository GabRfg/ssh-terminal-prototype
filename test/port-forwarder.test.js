// Testes do PortForwarder sem servidor SSH: um cliente falso implementa
// forwardOut() ligando direto num servidor TCP local. Cobre validação,
// tráfego, concorrência, falhas e ciclo de vida da porta.
const assert = require('assert');
const crypto = require('crypto');
const net = require('net');
const os = require('os');
const path = require('path');

const {
  PortForwarder,
  validateRule,
  describeOpenFailure,
  BIND_ADDRESS,
  OPEN_FAILURE,
} = require(path.join(__dirname, '..', 'src', 'main', 'port-forwarder'));

let passed = 0;
function ok(name) {
  passed++;
  console.log(`  ok  ${name}`);
}

/** Servidor de eco: devolve tudo o que recebe. Faz o papel do "banco". */
function startEchoServer() {
  return new Promise((resolve) => {
    const server = net.createServer((s) => {
      s.on('error', () => {});
      s.pipe(s);
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

/** Uma porta livre agora (o SO escolhe e a gente devolve). */
function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/**
 * Cliente SSH falso. forwardOut abre uma conexão TCP direta até o destino e a
 * entrega no lugar do canal SSH — ambos são streams Duplex.
 */
function fakeClient({ delayMs = 0, failWith = null } = {}) {
  const calls = [];
  return {
    calls,
    forwardOut(srcIP, srcPort, dstIP, dstPort, cb) {
      calls.push({ srcIP, srcPort, dstIP, dstPort });
      setTimeout(() => {
        if (failWith) {
          const err = new Error('(SSH) Channel open failure: simulated');
          err.reason = failWith;
          cb(err);
          return;
        }
        const ch = net.connect(dstPort, dstIP);
        ch.on('error', () => {});
        cb(undefined, ch);
      }, delayMs);
    },
  };
}

/** Conecta no túnel, envia `payload`, encerra o envio e devolve tudo o que voltar. */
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

/** Resolve quando o túnel fecha a conexão sem mandar nada. */
function expectClosedByTunnel(port) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1');
    let received = 0;
    s.on('data', (c) => { received += c.length; });
    s.on('error', () => {});
    s.on('close', () => (received === 0 ? resolve() : reject(new Error('recebeu dados'))));
    s.write('ping');
  });
}

function waitFor(emitter, event) {
  return new Promise((resolve) => emitter.once(event, resolve));
}

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

(async () => {
  const echo = await startEchoServer();
  const echoPort = echo.address().port;

  // --- validação -----------------------------------------------------------
  {
    const r = validateRule({ localPort: '5433', remoteHost: ' 127.0.0.1 ', remotePort: 5432 });
    assert.deepStrictEqual(r, { localPort: 5433, remoteHost: '127.0.0.1', remotePort: 5432 });

    // Campos extras somem: não há como pedir outro endereço de escuta.
    const extra = validateRule({ localPort: 5433, remoteHost: 'db', remotePort: 5432, bindAddress: '0.0.0.0', host: '0.0.0.0' });
    assert.deepStrictEqual(Object.keys(extra).sort(), ['localPort', 'remoteHost', 'remotePort']);

    assert.ok(validateRule({ localPort: 8080, remoteHost: 'db.internal', remotePort: 80 }));
    assert.ok(validateRule({ localPort: 8080, remoteHost: '::1', remotePort: 80 }), 'IPv6');

    const bad = [
      null,
      'texto',
      { localPort: 80, remoteHost: 'x', remotePort: 1 },          // privilegiada
      { localPort: 1023, remoteHost: 'x', remotePort: 1 },
      { localPort: 65536, remoteHost: 'x', remotePort: 1 },
      { localPort: 5433.5, remoteHost: 'x', remotePort: 1 },
      { localPort: '54a3', remoteHost: 'x', remotePort: 1 },
      { localPort: '', remoteHost: 'x', remotePort: 1 },
      { localPort: 5433, remoteHost: 'x', remotePort: 0 },
      { localPort: 5433, remoteHost: 'x', remotePort: 70000 },
      { localPort: 5433, remoteHost: '', remotePort: 5432 },
      { localPort: 5433, remoteHost: '   ', remotePort: 5432 },
      { localPort: 5433, remoteHost: 'a b', remotePort: 5432 },
      { localPort: 5433, remoteHost: 'host/../x', remotePort: 5432 },
      { localPort: 5433, remoteHost: 'x\ny', remotePort: 5432 },
      { localPort: 5433, remoteHost: 'a'.repeat(254), remotePort: 5432 },
      { localPort: 5433, remoteHost: 42, remotePort: 5432 },
    ];
    for (const input of bad) {
      assert.throws(() => validateRule(input), Error, JSON.stringify(input));
    }
    ok(`validacao aceita os casos validos e recusa ${bad.length} invalidos`);
  }

  // --- mensagens de falha do canal ----------------------------------------
  {
    const rule = { remoteHost: '127.0.0.1', remotePort: 5432 };
    const msg = (reason) => describeOpenFailure(Object.assign(new Error('x'), { reason }), rule);
    assert.match(msg(OPEN_FAILURE.ADMINISTRATIVELY_PROHIBITED), /AllowTcpForwarding/);
    assert.match(msg(OPEN_FAILURE.CONNECT_FAILED), /127\.0\.0\.1:5432/);
    assert.match(msg(OPEN_FAILURE.RESOURCE_SHORTAGE), /limite/);
    assert.match(msg(undefined), /Falha ao abrir/);
    ok('falhas de abertura viram mensagens acionaveis');
  }

  // --- sem sessão SSH, não abre -------------------------------------------
  {
    const fw = new PortForwarder();
    await assert.rejects(
      fw.start({ localPort: await freePort(), remoteHost: '127.0.0.1', remotePort: echoPort }),
      /Conecte-se/
    );
    ok('sem sessao SSH o tunel e recusado');
  }

  // --- tráfego ------------------------------------------------------------
  {
    const fw = new PortForwarder();
    const client = fakeClient();
    fw.attach(client);
    const localPort = await freePort();
    const info = await fw.start({ localPort, remoteHost: '127.0.0.1', remotePort: echoPort });

    assert.strictEqual(info.bindAddress, '127.0.0.1');
    assert.strictEqual(info.localPort, localPort);

    const small = await roundTrip(localPort, 'SELECT 1;');
    assert.strictEqual(small.toString(), 'SELECT 1;');
    assert.deepStrictEqual(
      { dstIP: client.calls[0].dstIP, dstPort: client.calls[0].dstPort },
      { dstIP: '127.0.0.1', dstPort: echoPort },
      'canal pedido para o destino da regra'
    );
    ok('dados vao e voltam pelo tunel');

    // 8 MiB aleatórios: exercita backpressure e confirma integridade.
    const big = crypto.randomBytes(8 * 1024 * 1024);
    const back = await roundTrip(localPort, big);
    assert.strictEqual(back.length, big.length);
    assert.strictEqual(sha(back), sha(big));
    ok('8 MiB atravessam intactos (sha256 confere)');

    // Conexões simultâneas, cada uma com conteúdo próprio.
    const payloads = Array.from({ length: 12 }, (_, i) => `conexao-${i}-` + crypto.randomBytes(2048).toString('hex'));
    const results = await Promise.all(payloads.map((p) => roundTrip(localPort, p)));
    results.forEach((r, i) => assert.strictEqual(r.toString(), payloads[i]));
    ok('12 conexoes simultaneas sem mistura de dados');

    // Contadores: espera o último evento atrasado.
    await new Promise((r) => setTimeout(r, 600));
    const [listed] = fw.list();
    const expected = 'SELECT 1;'.length + big.length + payloads.reduce((n, p) => n + p.length, 0);
    assert.strictEqual(listed.totalConnections, 14);
    assert.strictEqual(listed.activeConnections, 0, 'conexoes encerradas saem da contagem');
    assert.strictEqual(listed.bytesOut, expected);
    assert.strictEqual(listed.bytesIn, expected);
    ok('contadores de conexoes e bytes corretos');

    fw.detach();
  }

  // --- dados enviados antes de o canal abrir não se perdem ----------------
  {
    const fw = new PortForwarder();
    fw.attach(fakeClient({ delayMs: 150 }));
    const localPort = await freePort();
    await fw.start({ localPort, remoteHost: '127.0.0.1', remotePort: echoPort });

    const back = await roundTrip(localPort, 'enviado-antes-do-canal');
    assert.strictEqual(back.toString(), 'enviado-antes-do-canal');
    ok('dados enviados antes de o canal abrir ficam no buffer');
    fw.detach();
  }

  // --- escuta somente em loopback -----------------------------------------
  {
    const fw = new PortForwarder();
    fw.attach(fakeClient());
    const localPort = await freePort();
    await fw.start({ localPort, remoteHost: '127.0.0.1', remotePort: echoPort });

    const addr = fw.tunnels.get(fw.list()[0].id).server.address();
    assert.strictEqual(addr.address, BIND_ADDRESS);
    assert.strictEqual(addr.address, '127.0.0.1');

    // Tenta de fato chegar pela interface de rede desta máquina.
    const lanIp = Object.values(os.networkInterfaces())
      .flat()
      .find((i) => i && i.family === 'IPv4' && !i.internal);
    if (lanIp) {
      const refused = await new Promise((resolve) => {
        const s = net.connect(localPort, lanIp.address);
        s.on('connect', () => { s.destroy(); resolve(false); });
        s.on('error', () => resolve(true));
      });
      assert.ok(refused, `porta ${localPort} nao pode responder em ${lanIp.address}`);
      ok(`escuta so em 127.0.0.1 (recusado via ${lanIp.address})`);
    } else {
      ok('escuta so em 127.0.0.1 (sem interface de rede para testar externamente)');
    }
    fw.detach();
  }

  // --- falha no canal derruba só aquela conexão ---------------------------
  {
    const fw = new PortForwarder();
    const client = fakeClient({ failWith: OPEN_FAILURE.CONNECT_FAILED });
    fw.attach(client);
    const localPort = await freePort();
    await fw.start({ localPort, remoteHost: '127.0.0.1', remotePort: echoPort });

    const errorEvent = waitFor(fw, 'tunnel-error');
    await expectClosedByTunnel(localPort);
    const { message } = await errorEvent;
    assert.match(message, /não conseguiu conectar/);
    assert.strictEqual(fw.list().length, 1, 'tunel continua aberto');
    assert.strictEqual(fw.list()[0].lastError, message);

    // O destino "voltou": a próxima conexão funciona no mesmo túnel.
    client.forwardOut = fakeClient().forwardOut;
    const back = await roundTrip(localPort, 'de volta');
    assert.strictEqual(back.toString(), 'de volta');
    assert.strictEqual(fw.list()[0].lastError, null, 'erro limpo apos sucesso');
    ok('falha no canal fecha so aquela conexao; o tunel segue aceitando');
    fw.detach();
  }

  // --- porta ocupada e túnel duplicado -------------------------------------
  {
    const busy = net.createServer();
    await new Promise((r) => busy.listen(0, '127.0.0.1', r));
    const busyPort = busy.address().port;

    const fw = new PortForwarder();
    fw.attach(fakeClient());
    await assert.rejects(
      fw.start({ localPort: busyPort, remoteHost: '127.0.0.1', remotePort: echoPort }),
      /já está em uso/
    );
    assert.strictEqual(fw.list().length, 0);
    ok('porta ocupada vira mensagem clara e nenhum tunel fica registrado');

    const localPort = await freePort();
    await fw.start({ localPort, remoteHost: '127.0.0.1', remotePort: echoPort });
    await assert.rejects(
      fw.start({ localPort, remoteHost: '10.0.0.5', remotePort: 80 }),
      /Já existe um túnel/
    );
    ok('dois tuneis na mesma porta local sao recusados');

    fw.detach();
    busy.close();
  }

  // --- fechar libera a porta e derruba conexões abertas -------------------
  {
    const fw = new PortForwarder();
    fw.attach(fakeClient());
    const localPort = await freePort();
    const { id } = await fw.start({ localPort, remoteHost: '127.0.0.1', remotePort: echoPort });

    // Conexão que fica aberta (não encerra o envio).
    const open = net.connect(localPort, '127.0.0.1');
    open.on('error', () => {});
    await new Promise((r) => open.once('connect', r));
    open.write('mantendo aberta');
    await new Promise((r) => open.once('data', r));
    const openClosed = new Promise((r) => open.once('close', r));

    const closedEvent = waitFor(fw, 'tunnel-closed');
    assert.strictEqual(fw.stop(id), true);
    assert.deepStrictEqual(await closedEvent, { id });
    await openClosed;
    assert.strictEqual(fw.stop(id), false, 'parar de novo nao faz nada');

    // A porta precisa estar livre de verdade.
    const again = net.createServer();
    await new Promise((resolve, reject) => {
      again.once('error', reject);
      again.listen(localPort, '127.0.0.1', resolve);
    });
    again.close();
    ok('stop() derruba conexoes abertas e libera a porta');
  }

  // --- encerrar a sessão fecha todos os túneis ----------------------------
  {
    const fw = new PortForwarder();
    const client = fakeClient();
    fw.attach(client);
    const p1 = await freePort();
    await fw.start({ localPort: p1, remoteHost: '127.0.0.1', remotePort: echoPort });
    const p2 = await freePort();
    await fw.start({ localPort: p2, remoteHost: '127.0.0.1', remotePort: echoPort });

    // Aviso atrasado de uma conexão ANTERIOR: não pode derrubar nada.
    fw.detach({ outro: 'cliente' });
    assert.strictEqual(fw.list().length, 2, 'detach de cliente antigo e ignorado');

    fw.detach(client);
    assert.strictEqual(fw.list().length, 0);
    assert.strictEqual(fw.client, null);
    await assert.rejects(fw.start({ localPort: p1, remoteHost: '127.0.0.1', remotePort: echoPort }), /Conecte-se/);

    for (const p of [p1, p2]) {
      const s = net.createServer();
      await new Promise((resolve, reject) => {
        s.once('error', reject);
        s.listen(p, '127.0.0.1', resolve);
      });
      s.close();
    }
    ok('fim da sessao fecha todos os tuneis e libera as portas');
  }

  echo.close();
  console.log(`\n${passed} grupos de teste passaram.`);
})().catch((err) => {
  console.error('\nFALHOU:', err);
  process.exit(1);
});
