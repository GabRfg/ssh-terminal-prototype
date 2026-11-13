// Teste de integração: SFTP de ponta a ponta sobre SSH de verdade.
//
// Sobe um servidor SSH em memória (ssh2.Server) com subsistema SFTP apoiado
// numa pasta temporária real, conecta nele com o SshService real — handshake,
// verificação de host e autenticação incluídos — e exercita navegação e
// transferência de arquivos. Sem Docker e sem rede externa: tudo em 127.0.0.1.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { utils } = require('ssh2');

const base = path.join(__dirname, '..', 'src', 'main');
const { SshService } = require(path.join(base, 'ssh-service'));
const { KnownHostsStore } = require(path.join(base, 'known-hosts'));
const { SftpService } = require(path.join(base, 'sftp-service'));
const { createSftpServer, USER, PASS } = require('./helpers/sftp-test-server');

const { STATUS_CODE } = utils.sftp;

let passed = 0;
function ok(name) {
  passed++;
  console.log(`  ok  ${name}`);
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

/** Espera o desfecho (done/error/cancelled) de uma transferência. */
function waitTransfer(service, id) {
  return new Promise((resolve) => {
    const handler = (t) => {
      if (t.id === id && t.status !== 'running') {
        service.removeListener('transfer-update', handler);
        resolve(t);
      }
    };
    service.on('transfer-update', handler);
  });
}

/** Conecta o SshService real e espera a sessão de terminal ficar ativa. */
async function connectService(sshPort) {
  const dir = tempDir('sftp-kh-');
  const sftp = new SftpService();
  const service = new SshService(new KnownHostsStore(path.join(dir, 'known-hosts.json')), null, sftp);

  service.on('host-key-prompt', () => service.resolveHostKeyPrompt(true));
  service.on('error', (e) => {
    throw new Error(`erro SSH inesperado: ${e.stage}: ${e.error}`);
  });

  const connected = new Promise((resolve) => {
    const handler = (s) => {
      if (s.status === 'connected') {
        service.removeListener('status', handler);
        resolve();
      }
    };
    service.on('status', handler);
  });
  service.connect({ host: '127.0.0.1', port: sshPort, username: USER, password: PASS, cols: 80, rows: 24 });
  await connected;
  return { service, sftp };
}

(async () => {
  // --- servidor com SFTP habilitado ----------------------------------------
  const root = tempDir('sftp-root-');
  fs.mkdirSync(path.join(root, 'projetos'));
  fs.mkdirSync(path.join(root, 'vazia'));
  fs.writeFileSync(path.join(root, 'leia-me.txt'), 'conteúdo de teste\n');
  fs.writeFileSync(path.join(root, 'projetos', 'app.log'), 'linha 1\nlinha 2\n');
  fs.writeFileSync(path.join(root, '.oculto'), 'x');

  const ssh = createSftpServer({ root });
  const sshPort = await listen(ssh);
  const { service, sftp } = await connectService(sshPort);

  assert.strictEqual(sftp.available, true, 'sftp recebeu o cliente apos autenticacao');
  ok('SshService autentica e entrega a sessao ao SftpService');

  // --- listagem -------------------------------------------------------------
  {
    const listing = await sftp.list(null);
    assert.strictEqual(listing.path, '/', 'realpath de "." resolve para a raiz exposta');
    assert.strictEqual(listing.parent, null, 'a raiz não tem pasta acima');

    const names = listing.entries.map((e) => e.name);
    assert.deepStrictEqual(names, ['projetos', 'vazia', '.oculto', 'leia-me.txt'],
      'pastas primeiro, depois arquivos, cada grupo em ordem alfabética');

    const arquivo = listing.entries.find((e) => e.name === 'leia-me.txt');
    assert.strictEqual(arquivo.type, 'file');
    assert.strictEqual(arquivo.size, Buffer.byteLength('conteúdo de teste\n'));
    assert.ok(arquivo.mtimeMs > 0, 'mtime preenchido');
    assert.ok(arquivo.mode > 0, 'modo preenchido');
    assert.strictEqual(listing.entries.find((e) => e.name === 'projetos').type, 'dir');
    assert.strictEqual(listing.truncated, false);
    ok('listagem traz tipo, tamanho e data, com pastas primeiro');
  }

  {
    const listing = await sftp.list('/projetos');
    assert.strictEqual(listing.path, '/projetos');
    assert.strictEqual(listing.parent, '/', 'pasta acima calculada');
    assert.deepStrictEqual(listing.entries.map((e) => e.name), ['app.log']);
    ok('navegar para subpasta devolve a pasta acima');
  }

  {
    await assert.rejects(() => sftp.list('/nao-existe'), /não existe/);
    ok('pasta inexistente vira mensagem clara');
  }

  // --- link simbólico: o tipo é o do destino, para poder navegar ------------
  {
    fs.symlinkSync(path.join(root, 'projetos'), path.join(root, 'atalho-pasta'), 'dir');
    fs.symlinkSync(path.join(root, 'leia-me.txt'), path.join(root, 'atalho-arquivo'));
    fs.symlinkSync(path.join(root, 'nao-existe'), path.join(root, 'atalho-quebrado'));

    const listing = await sftp.list('/');
    const byName = Object.fromEntries(listing.entries.map((e) => [e.name, e]));

    assert.strictEqual(byName['atalho-pasta'].type, 'dir');
    assert.strictEqual(byName['atalho-pasta'].symlink, true);
    assert.strictEqual(byName['atalho-arquivo'].type, 'file');
    assert.strictEqual(byName['atalho-arquivo'].symlink, true);
    assert.strictEqual(byName['atalho-quebrado'].type, 'other', 'link quebrado não quebra a listagem');

    // E navegar pelo link funciona.
    const dentro = await sftp.list('/atalho-pasta');
    assert.deepStrictEqual(dentro.entries.map((e) => e.name), ['app.log']);
    ok('link simbolico mostra o tipo do destino e e navegavel');

    for (const l of ['atalho-pasta', 'atalho-arquivo', 'atalho-quebrado']) {
      fs.unlinkSync(path.join(root, l));
    }
  }

  // --- criar pasta ----------------------------------------------------------
  {
    const criado = await sftp.mkdir('/', 'nova-pasta');
    assert.strictEqual(criado, '/nova-pasta');
    assert.ok(fs.statSync(path.join(root, 'nova-pasta')).isDirectory(), 'existe no disco do servidor');

    await assert.rejects(() => sftp.mkdir('/', 'nova-pasta'), /Já existe um item chamado/);
    await assert.rejects(() => sftp.mkdir('/', '../fora'), /inválido/);
    ok('criar pasta funciona, repetir e recusado, travessia e recusada');
  }

  // --- renomear -------------------------------------------------------------
  {
    const novo = await sftp.rename('/nova-pasta', 'renomeada');
    assert.strictEqual(novo, '/renomeada');
    assert.ok(fs.existsSync(path.join(root, 'renomeada')));
    assert.ok(!fs.existsSync(path.join(root, 'nova-pasta')));

    // O novo nome é só um nome: não dá para mover o item para outra pasta.
    await assert.rejects(() => sftp.rename('/renomeada', '/tmp/escapou'), /inválido/);
    await assert.rejects(() => sftp.rename('/renomeada', '../escapou'), /inválido/);
    await assert.rejects(() => sftp.rename('/renomeada', 'vazia'), /Já existe um item chamado/);
    assert.ok(fs.existsSync(path.join(root, 'renomeada')), 'nada foi movido');
    ok('renomear fica na mesma pasta e nao sobrescreve');
  }

  // --- apagar ---------------------------------------------------------------
  {
    assert.strictEqual(await sftp.remove('/renomeada'), 'dir');
    assert.ok(!fs.existsSync(path.join(root, 'renomeada')));

    fs.writeFileSync(path.join(root, 'descartavel.txt'), 'x');
    assert.strictEqual(await sftp.remove('/descartavel.txt'), 'file');
    assert.ok(!fs.existsSync(path.join(root, 'descartavel.txt')));

    // Pasta com conteúdo: recusada, porque apagar em cascata por engano é
    // irreversível.
    await assert.rejects(() => sftp.remove('/projetos'), /não está vazia/);
    assert.ok(fs.existsSync(path.join(root, 'projetos', 'app.log')), 'conteúdo intacto');

    await assert.rejects(() => sftp.remove('/'), /raiz não pode ser apagada/);
    ok('apagar arquivo e pasta vazia; pasta com conteudo e recusada');
  }

  // --- download -------------------------------------------------------------
  const destino = tempDir('sftp-dl-');
  {
    const alvo = path.join(destino, 'baixado.txt');
    const t = await sftp.download('/leia-me.txt', alvo);
    assert.strictEqual(t.direction, 'download');
    assert.strictEqual(t.total, Buffer.byteLength('conteúdo de teste\n'));

    const fim = await waitTransfer(sftp, t.id);
    assert.strictEqual(fim.status, 'done', fim.error || '');
    assert.strictEqual(fs.readFileSync(alvo, 'utf8'), 'conteúdo de teste\n');
    assert.strictEqual(fim.transferred, fim.total);
    assert.ok(!fs.existsSync(`${alvo}.part`), 'o arquivo .part foi renomeado');
    assert.deepStrictEqual(sftp.list_transfers(), [], 'a transferência saiu da lista');
    ok('download grava o conteudo correto e some o .part');
  }

  // Arquivo grande: exercita os offsets de leitura e a janela do protocolo.
  {
    const grande = crypto.randomBytes(3 * 1024 * 1024);
    fs.writeFileSync(path.join(root, 'grande.bin'), grande);
    const alvo = path.join(destino, 'grande.bin');

    const t = await sftp.download('/grande.bin', alvo);
    const fim = await waitTransfer(sftp, t.id);
    assert.strictEqual(fim.status, 'done', fim.error || '');
    assert.strictEqual(sha(fs.readFileSync(alvo)), sha(grande));
    ok('3 MiB baixados, sha256 confere');
  }

  {
    await assert.rejects(
      () => sftp.download('/projetos', path.join(destino, 'x')),
      /Só é possível baixar arquivos/
    );
    await assert.rejects(
      () => sftp.download('/leia-me.txt', 'relativo.txt'),
      /Caminho local inválido/
    );
    ok('baixar pasta e caminho local relativo sao recusados');
  }

  // --- upload ---------------------------------------------------------------
  {
    const origem = path.join(destino, 'enviar.txt');
    fs.writeFileSync(origem, 'vindo da máquina local\n');

    const t = await sftp.upload(origem, '/projetos');
    assert.strictEqual(t.direction, 'upload');
    assert.strictEqual(t.remotePath, '/projetos/enviar.txt');

    const fim = await waitTransfer(sftp, t.id);
    assert.strictEqual(fim.status, 'done', fim.error || '');
    assert.strictEqual(
      fs.readFileSync(path.join(root, 'projetos', 'enviar.txt'), 'utf8'),
      'vindo da máquina local\n'
    );
    assert.strictEqual(fim.transferred, fim.total);
    ok('upload grava no servidor com o mesmo nome');
  }

  {
    const origem = path.join(destino, 'grande-envio.bin');
    const grande = crypto.randomBytes(3 * 1024 * 1024);
    fs.writeFileSync(origem, grande);

    const t = await sftp.upload(origem, '/');
    const fim = await waitTransfer(sftp, t.id);
    assert.strictEqual(fim.status, 'done', fim.error || '');
    assert.strictEqual(sha(fs.readFileSync(path.join(root, 'grande-envio.bin'))), sha(grande));
    assert.strictEqual(fim.transferred, grande.length, 'progresso chegou ao total');
    ok('3 MiB enviados, sha256 confere');
  }

  // Sem overwrite, um arquivo existente é preservado; com overwrite, trocado.
  {
    const origem = path.join(destino, 'enviar.txt');
    fs.writeFileSync(origem, 'segunda versão\n');
    const antes = fs.readFileSync(path.join(root, 'projetos', 'enviar.txt'), 'utf8');

    const err = await sftp.upload(origem, '/projetos').then(
      () => null,
      (e) => e
    );
    assert.ok(err, 'deveria recusar');
    assert.strictEqual(err.code, 'EXISTS', 'código estável para a interface perguntar');
    assert.match(err.message, /Já existe um arquivo chamado/);
    assert.strictEqual(
      fs.readFileSync(path.join(root, 'projetos', 'enviar.txt'), 'utf8'),
      antes,
      'o arquivo no servidor não foi tocado'
    );

    const t = await sftp.upload(origem, '/projetos', { overwrite: true });
    const fim = await waitTransfer(sftp, t.id);
    assert.strictEqual(fim.status, 'done', fim.error || '');
    assert.strictEqual(
      fs.readFileSync(path.join(root, 'projetos', 'enviar.txt'), 'utf8'),
      'segunda versão\n'
    );
    ok('sem overwrite o arquivo existente e preservado; com overwrite, trocado');
  }

  {
    await assert.rejects(() => sftp.upload(destino, '/'), /Só é possível enviar arquivos/);
    await assert.rejects(
      () => sftp.upload(path.join(destino, 'nao-existe'), '/'),
      /Não foi possível ler o arquivo local/
    );
    ok('enviar pasta ou arquivo inexistente vira mensagem clara');
  }

  // --- transferências simultâneas -------------------------------------------
  {
    const arquivos = [];
    for (let i = 0; i < 4; i++) {
      const dados = crypto.randomBytes(512 * 1024);
      fs.writeFileSync(path.join(root, `lote-${i}.bin`), dados);
      arquivos.push(dados);
    }

    const iniciadas = await Promise.all(
      arquivos.map((_, i) => sftp.download(`/lote-${i}.bin`, path.join(destino, `lote-${i}.bin`)))
    );
    const fins = await Promise.all(iniciadas.map((t) => waitTransfer(sftp, t.id)));

    fins.forEach((fim, i) => {
      assert.strictEqual(fim.status, 'done', fim.error || '');
      assert.strictEqual(sha(fs.readFileSync(path.join(destino, `lote-${i}.bin`))), sha(arquivos[i]));
    });
    assert.strictEqual(new Set(iniciadas.map((t) => t.id)).size, 4, 'ids distintos');
    ok('4 transferencias simultaneas no mesmo canal, sem mistura de dados');
  }

  // --- cancelamento ---------------------------------------------------------
  {
    const dados = crypto.randomBytes(8 * 1024 * 1024);
    fs.writeFileSync(path.join(root, 'cancelar.bin'), dados);
    const alvo = path.join(destino, 'cancelar.bin');

    const t = await sftp.download('/cancelar.bin', alvo);
    const fim = waitTransfer(sftp, t.id);
    assert.strictEqual(sftp.cancel(t.id), true);

    const resultado = await fim;
    assert.strictEqual(resultado.status, 'cancelled');
    assert.match(resultado.error, /cancelada/);
    assert.ok(!fs.existsSync(alvo), 'nenhum arquivo truncado com o nome final');
    assert.ok(!fs.existsSync(`${alvo}.part`), 'o parcial foi removido');
    ok('cancelar download nao deixa arquivo pela metade');
  }

  // --- permissão recusada pelo servidor -------------------------------------
  {
    const rootNeg = tempDir('sftp-neg-');
    fs.writeFileSync(path.join(rootNeg, 'secreto.txt'), 'x');
    const servidorNeg = createSftpServer({
      root: rootNeg,
      deny: (op) => (op === 'OPEN' || op === 'OPENDIR' ? STATUS_CODE.PERMISSION_DENIED : null),
    });
    const portaNeg = await listen(servidorNeg);
    const { service: s2, sftp: f2 } = await connectService(portaNeg);

    await assert.rejects(() => f2.list('/'), /Sem permissão/);

    const t = await f2.download('/secreto.txt', path.join(destino, 'secreto.txt'));
    const fim = await waitTransfer(f2, t.id);
    assert.strictEqual(fim.status, 'error');
    assert.match(fim.error, /Sem permissão/);
    assert.ok(!fs.existsSync(path.join(destino, 'secreto.txt')));
    ok('recusa de permissao do servidor vira mensagem, sem arquivo local');

    s2.disconnect();
    servidorNeg.close();
  }

  // --- servidor sem subsistema SFTP ----------------------------------------
  {
    const servidorSemSftp = createSftpServer({ root, allowSftp: false });
    const porta = await listen(servidorSemSftp);
    const { service: s3, sftp: f3 } = await connectService(porta);

    await assert.rejects(() => f3.list('/'), /não ofereceu o SFTP/);
    // Uma segunda tentativa também falha de forma limpa, sem canal pendurado.
    await assert.rejects(() => f3.list('/'), /não ofereceu o SFTP/);
    ok('servidor sem subsistema sftp -> mensagem apontando o sshd_config');

    s3.disconnect();
    servidorSemSftp.close();
  }

  // --- queda da sessão cancela transferências -------------------------------
  {
    const { service: s4, sftp: f4 } = await connectService(sshPort);
    const alvo = path.join(destino, 'durante-queda.bin');

    const t = await f4.download('/cancelar.bin', alvo);
    const fim = waitTransfer(f4, t.id);

    s4.removeAllListeners('error');
    s4.on('error', () => {});
    // Simula a rede caindo no meio da transferência. (_sock é interno do ssh2;
    // aceitável num teste, nunca no código do app.)
    s4.client._sock.destroy();

    const resultado = await fim;
    assert.notStrictEqual(resultado.status, 'done');
    assert.strictEqual(f4.available, false, 'o serviço esqueceu a sessão');
    assert.deepStrictEqual(f4.list_transfers(), []);
    assert.ok(!fs.existsSync(alvo), 'nenhum arquivo truncado com o nome final');
    ok('queda da conexao SSH aborta a transferencia e esquece a sessao');
  }

  // --- desconectar fecha o canal -------------------------------------------
  {
    service.disconnect();
    assert.strictEqual(sftp.available, false);
    await assert.rejects(() => sftp.list('/'), /Sem sessão SSH ativa/);
    ok('desconectar fecha o canal SFTP');
  }

  ssh.close();
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(destino, { recursive: true, force: true });

  console.log(`\n${passed} grupos de teste passaram.`);
  // O servidor SSH de teste pode manter timers de keepalive; encerra limpo.
  setTimeout(() => process.exit(0), 50);
})().catch((err) => {
  console.error('\nFALHOU:', err);
  process.exit(1);
});
