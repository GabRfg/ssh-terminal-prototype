// Fila de transferências do painel duplo, de ponta a ponta: SshService real,
// SftpService, LocalFiles e TransferQueue contra o servidor SFTP de teste.
// Inclui um servidor "malicioso" com nomes feitos para escapar da pasta.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const base = path.join(__dirname, '..', 'src', 'main');
const { SshService } = require(path.join(base, 'ssh-service'));
const { KnownHostsStore } = require(path.join(base, 'known-hosts'));
const { SftpService } = require(path.join(base, 'sftp-service'));
const { LocalFiles } = require(path.join(base, 'local-files'));
const { TransferQueue } = require(path.join(base, 'transfer-queue'));
const { createSftpServer, USER, PASS } = require('./helpers/sftp-test-server');
const { makeTmp } = require('./helpers/tmp');

let passed = 0;
function ok(name) {
  passed++;
  console.log(`  ok  ${name}`);
}

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

function tree(dir) {
  const out = [];
  const walk = (d, rel) => {
    for (const n of fs.readdirSync(d).sort()) {
      const full = path.join(d, n);
      const r = rel ? `${rel}/${n}` : n;
      if (fs.lstatSync(full).isDirectory()) {
        out.push(`${r}/`);
        walk(full, r);
      } else {
        out.push(r);
      }
    }
  };
  walk(dir, '');
  return out;
}

/** Espera todos os itens de um lote ficarem em estado final. */
function settle(queue, batchId) {
  const final = new Set(['done', 'error', 'cancelled', 'skipped']);
  return new Promise((resolve) => {
    const check = () => {
      const items = queue.list().filter((i) => i.batchId === batchId);
      if (items.every((i) => final.has(i.status))) {
        queue.removeListener('item', check);
        resolve(items);
      }
    };
    queue.on('item', check);
    check();
  });
}

async function setup(serverOptions, queueOptions = {}) {
  const remoteRoot = makeTmp('q-remote-');
  const server = createSftpServer({ root: remoteRoot, ...serverOptions(remoteRoot) });
  const port = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));

  const local = makeTmp('q-local-');
  const localFiles = new LocalFiles({ storePath: path.join(makeTmp('q-store-'), 'roots.json') });
  await localFiles.addRoot(local);

  const sftp = new SftpService();
  const ssh = new SshService(new KnownHostsStore(path.join(makeTmp('q-kh-'), 'kh.json')), null, sftp);
  ssh.on('host-key-prompt', () => ssh.resolveHostKeyPrompt(true));
  ssh.on('error', () => {});

  const calls = { conflicts: [], batches: [] };
  const logs = [];
  const queue = new TransferQueue({
    sftp,
    localFiles,
    resolveConflict: async (info) => {
      calls.conflicts.push(info);
      return queueOptions.conflict ? queueOptions.conflict(info) : { action: 'skip' };
    },
    confirmBatch: async (summary) => {
      calls.batches.push(summary);
      return queueOptions.confirm ? queueOptions.confirm(summary) : true;
    },
    limits: queueOptions.limits,
  });
  queue.on('log', (l) => logs.push(l));

  await new Promise((resolve) => {
    ssh.on('status', (s) => s.status === 'connected' && resolve());
    ssh.connect({ host: '127.0.0.1', port, username: USER, password: PASS, cols: 80, rows: 24 });
  });
  return { server, remoteRoot, local, localFiles, sftp, ssh, queue, calls, logs };
}

(async () => {
  let conflictAnswer = () => ({ action: 'skip' });
  const env = await setup(
    (root) => {
      fs.mkdirSync(path.join(root, 'docs', 'sub'), { recursive: true });
      fs.mkdirSync(path.join(root, 'hostil'));
      fs.writeFileSync(path.join(root, 'docs', 'relatorio.pdf'), crypto.randomBytes(3 * 1024 * 1024));
      fs.writeFileSync(path.join(root, 'docs', 'sub', 'a.txt'), 'conteudo a');
      fs.writeFileSync(path.join(root, 'hostil', 'ok.txt'), 'legitimo');
      return {
        extraEntries: {
          '/hostil': [
            { name: '../../escapou.txt', type: 'file', size: 5 },
            { name: 'CON', type: 'file', size: 5 },
            { name: 'nul.txt', type: 'file', size: 5 },
            { name: 'foto.jpg:oculto.exe', type: 'file', size: 5 },
            { name: 'fatura‮fdp.exe', type: 'file', size: 5 },
            { name: 'config.', type: 'file', size: 5 },
            { name: 'raiz', type: 'link' },
          ],
        },
      };
    },
    { conflict: (i) => conflictAnswer(i) }
  );
  const { remoteRoot, local, sftp, queue, calls, logs } = env;
  const big = fs.readFileSync(path.join(remoteRoot, 'docs', 'relatorio.pdf'));

  // --- download de arquivo solto --------------------------------------------
  {
    const entry = await sftp.statEntry('/docs/relatorio.pdf');
    const batch = await queue.enqueueDownload([entry], local);
    const [item] = await settle(queue, batch.id);
    assert.strictEqual(item.status, 'done', item.error);
    assert.strictEqual(sha(fs.readFileSync(path.join(local, 'relatorio.pdf'))), sha(big));
    assert.strictEqual(calls.batches.length, 0, 'arquivo solto nao pede confirmacao');
    ok('download direto para a pasta local aberta, sha256 confere');
  }

  // --- pasta inteira ---------------------------------------------------------
  {
    const batch = await queue.enqueueDownload([await sftp.statEntry('/docs')], local);
    const items = await settle(queue, batch.id);
    assert.ok(items.every((i) => i.status === 'done'), JSON.stringify(items));
    assert.deepStrictEqual(tree(path.join(local, 'docs')), ['relatorio.pdf', 'sub/', 'sub/a.txt']);
    ok('pasta remota baixada inteira, com subpasta');
  }

  // --- servidor malicioso ------------------------------------------------------
  {
    const sandbox = makeTmp('q-evil-');
    const dest = path.join(sandbox, 'destino');
    fs.mkdirSync(dest);
    await env.localFiles.addRoot(dest);

    const batch = await queue.enqueueDownload([await sftp.statEntry('/hostil')], dest);
    const items = await settle(queue, batch.id);
    assert.deepStrictEqual(tree(sandbox), ['destino/', 'destino/hostil/', 'destino/hostil/ok.txt'], 'nada fora da pasta');

    const skipped = items.filter((i) => i.status === 'skipped');
    assert.strictEqual(skipped.length, 7, JSON.stringify(skipped));
    const reason = (n) => skipped.find((i) => i.name.endsWith(n)).error;
    assert.match(reason('../../escapou.txt'), /separador/);
    assert.match(reason('CON'), /reservado/);
    assert.match(reason('fatura⟨U+202E⟩fdp.exe'), /direção/);
    assert.match(reason('raiz'), /link/);
    assert.ok(items.every((i) => !i.name.includes('‮')), 'nome exibido sem caractere ativo');
    assert.strictEqual(calls.batches.length, 1, 'pasta com itens pulados pede confirmacao');
    assert.strictEqual(calls.batches[0].skipped, 7);
    assert.ok(logs.some((l) => l.level === 'warn' && /Pulado: .*CON/.test(l.message)), 'pulados no log');
    ok('servidor malicioso: 6 nomes hostis e 1 link pulados, nada gravado fora da pasta');

    // Mesmo um item hostil pedido diretamente (sem pasta) é recusado.
    const direct = await queue.enqueueDownload([{ path: '/hostil/CON', type: 'file', size: 5 }], dest);
    const [d] = await settle(queue, direct.id);
    assert.strictEqual(d.status, 'skipped');
    ok('item hostil pedido diretamente tambem e pulado');
  }

  // --- conflitos ----------------------------------------------------------------
  {
    const target = path.join(local, 'relatorio.pdf');
    fs.writeFileSync(target, 'versao local');
    const entry = await sftp.statEntry('/docs/relatorio.pdf');

    conflictAnswer = () => ({ action: 'skip' });
    let [item] = await settle(queue, (await queue.enqueueDownload([entry], local)).id);
    assert.strictEqual(item.status, 'skipped');
    assert.strictEqual(fs.readFileSync(target, 'utf8'), 'versao local');

    conflictAnswer = () => ({ action: 'rename' });
    [item] = await settle(queue, (await queue.enqueueDownload([entry], local)).id);
    assert.strictEqual(item.status, 'done');
    assert.strictEqual(sha(fs.readFileSync(path.join(local, 'relatorio (1).pdf'))), sha(big));

    conflictAnswer = () => ({ action: 'overwrite' });
    [item] = await settle(queue, (await queue.enqueueDownload([entry], local)).id);
    assert.strictEqual(sha(fs.readFileSync(target)), sha(big));

    // "Fazer o mesmo nos demais": uma pergunta para a pasta inteira.
    const before = calls.conflicts.length;
    conflictAnswer = () => ({ action: 'skip', applyToAll: true });
    const items = await settle(queue, (await queue.enqueueDownload([await sftp.statEntry('/docs')], local)).id);
    assert.strictEqual(calls.conflicts.length - before, 1);
    assert.strictEqual(items.filter((i) => i.status === 'skipped').length, 2);

    // Cancelar no conflito cancela o resto do lote.
    conflictAnswer = () => ({ action: 'cancel' });
    const cancelled = await settle(queue, (await queue.enqueueDownload([await sftp.statEntry('/docs')], local)).id);
    assert.ok(cancelled.every((i) => i.status === 'cancelled'), JSON.stringify(cancelled.map((i) => i.status)));
    ok('conflito: pular, manter os dois, substituir, aplicar aos demais e cancelar o lote');
  }

  // --- upload de pasta ----------------------------------------------------------
  {
    const proj = path.join(local, 'projeto');
    fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
    fs.writeFileSync(path.join(proj, 'README.md'), '# projeto');
    const payload = crypto.randomBytes(1024 * 1024);
    fs.writeFileSync(path.join(proj, 'src', 'dados.bin'), payload);
    fs.mkdirSync(path.join(proj, '.ssh'));
    fs.writeFileSync(path.join(proj, '.ssh', 'id_ed25519'), 'CHAVE PRIVADA');
    const secret = makeTmp('q-secret-');
    fs.writeFileSync(path.join(secret, 'senha.txt'), 'nao pode sair');
    fs.symlinkSync(secret, path.join(proj, 'atalho'), 'junction');

    fs.mkdirSync(path.join(remoteRoot, 'uploads'));
    const src = await env.localFiles.fileForUpload(proj);
    const items = await settle(queue, (await queue.enqueueUpload([src], '/uploads')).id);
    assert.deepStrictEqual(tree(path.join(remoteRoot, 'uploads')), ['projeto/', 'projeto/README.md', 'projeto/src/', 'projeto/src/dados.bin']);
    assert.strictEqual(sha(fs.readFileSync(path.join(remoteRoot, 'uploads', 'projeto', 'src', 'dados.bin'))), sha(payload));
    const skipped = items.filter((i) => i.status === 'skipped').map((i) => `${i.name}: ${i.error}`);
    assert.strictEqual(skipped.length, 2, skipped.join(' | '));
    assert.ok(skipped.some((s) => /atalho: .*junction/.test(s)));
    assert.ok(skipped.some((s) => /\.ssh: .*protegido/.test(s)));
    ok('upload de pasta: junction e .ssh nao saem da maquina');

    // Conflito no servidor: manter os dois gera "README (1).md".
    conflictAnswer = () => ({ action: 'rename' });
    const readme = await env.localFiles.fileForUpload(path.join(proj, 'README.md'));
    const [up] = await settle(queue, (await queue.enqueueUpload([readme], '/uploads/projeto')).id);
    assert.strictEqual(up.status, 'done', up.error);
    assert.ok(fs.existsSync(path.join(remoteRoot, 'uploads', 'projeto', 'README (1).md')));

    conflictAnswer = () => ({ action: 'overwrite' });
    fs.writeFileSync(path.join(proj, 'README.md'), '# versao nova');
    const [ov] = await settle(queue, (await queue.enqueueUpload([await env.localFiles.fileForUpload(path.join(proj, 'README.md'))], '/uploads/projeto')).id);
    assert.strictEqual(ov.status, 'done', ov.error);
    assert.strictEqual(fs.readFileSync(path.join(remoteRoot, 'uploads', 'projeto', 'README.md'), 'utf8'), '# versao nova');
    ok('upload com conflito: manter os dois e substituir');
  }

  // --- fila maior que a concorrencia -------------------------------------------
  {
    const many = path.join(local, 'muitos');
    fs.mkdirSync(many);
    for (let i = 0; i < 9; i++) fs.writeFileSync(path.join(many, `f${i}.bin`), crypto.randomBytes(64 * 1024));
    fs.mkdirSync(path.join(remoteRoot, 'lote'));
    let peak = 0;
    const watch = () => {
      peak = Math.max(peak, queue.list().filter((i) => i.status === 'running').length);
    };
    queue.on('item', watch);
    const sources = await Promise.all(fs.readdirSync(many).map((n) => env.localFiles.fileForUpload(path.join(many, n))));
    const items = await settle(queue, (await queue.enqueueUpload(sources, '/lote')).id);
    queue.removeListener('item', watch);
    assert.ok(items.every((i) => i.status === 'done'));
    assert.strictEqual(fs.readdirSync(path.join(remoteRoot, 'lote')).length, 9);
    assert.ok(peak <= 2, `no maximo 2 simultaneas (pico ${peak})`);
    ok(`9 arquivos na fila, no maximo ${peak} simultaneos`);
  }

  // --- cancelar e sessao encerrada ----------------------------------------------
  {
    fs.writeFileSync(path.join(remoteRoot, 'grande.bin'), crypto.randomBytes(48 * 1024 * 1024));
    const cancelDir = makeTmp('q-cancel-');
    await env.localFiles.addRoot(cancelDir);
    const batch = await queue.enqueueDownload([await sftp.statEntry('/grande.bin')], cancelDir);
    // Cancela assim que a transferência começar de fato.
    await new Promise((resolve) => {
      const h = (i) => {
        if (i.batchId === batch.id && i.status === 'running') {
          queue.removeListener('item', h);
          queue.cancel(i.id);
          resolve();
        }
      };
      queue.on('item', h);
    });
    const [item] = await settle(queue, batch.id);
    assert.strictEqual(item.status, 'cancelled', `${item.status} ${item.error}`);
    assert.ok(item.transferred < item.size, 'cancelado no meio');
    assert.deepStrictEqual(fs.readdirSync(cancelDir), [], 'nem arquivo nem .part');
    ok('cancelar remove o item e nao deixa .part');

    fs.mkdirSync(path.join(remoteRoot, 'varios'));
    for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(remoteRoot, 'varios', `g${i}.bin`), crypto.randomBytes(4 * 1024 * 1024));
    const dropped = await queue.enqueueDownload([await sftp.statEntry('/varios')], local);
    await new Promise((r) => setTimeout(r, 30));
    env.ssh.disconnect();
    const after = await settle(queue, dropped.id);
    const notDone = after.filter((i) => i.status !== 'done');
    assert.ok(notDone.length > 0 && notDone.every((i) => i.status === 'error' || i.status === 'cancelled'), JSON.stringify(after.map((i) => i.status)));
    assert.ok(notDone.some((i) => /encerrada/.test(i.error || '')));
    assert.ok(!fs.readdirSync(path.join(local, 'varios')).some((n) => n.endsWith('.part')), 'sem .part apos queda');
    ok('sessao encerrada: itens na fila e em andamento falham, sem .part');
  }

  // --- limpar concluidos ----------------------------------------------------------
  {
    queue.clearFinished('upload');
    assert.ok(queue.list().every((i) => i.direction === 'download'));
    ok('limpar concluidos por direcao');
  }

  env.server.close();
  console.log(`\n${passed} grupos de teste passaram.`);
  setTimeout(() => process.exit(0), 50);
})().catch((err) => {
  console.error('\nFALHOU:', err);
  process.exit(1);
});
