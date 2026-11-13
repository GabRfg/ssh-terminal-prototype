// Testes de unidade do SftpService: validação de caminhos e nomes, tradução de
// erros do protocolo e recusa de operações sem sessão. Sem rede e sem servidor
// — a parte de ponta a ponta está em sftp.ssh.test.js.
const assert = require('assert');
const path = require('path');
const { utils } = require('ssh2');

const base = path.join(__dirname, '..', 'src', 'main');
const {
  SftpService,
  validateRemotePath,
  validateName,
  validateLocalPath,
  joinRemote,
  parentOf,
  describeError,
  MAX_TRANSFERS,
} = require(path.join(base, 'sftp-service'));

const { STATUS_CODE } = utils.sftp;

let passed = 0;
function ok(name) {
  passed++;
  console.log(`  ok  ${name}`);
}

function rejects(fn, pattern, label) {
  assert.throws(fn, pattern, label);
}

// --- caminhos remotos -------------------------------------------------------
{
  for (const valid of ['/', '/home/deploy', '.', 'relativo/sub', '/com espaço/x', '/ação']) {
    assert.strictEqual(validateRemotePath(valid), valid, `deveria aceitar ${valid}`);
  }

  const invalid = [
    ['', 'string vazia'],
    [null, 'null'],
    [undefined, 'undefined'],
    [42, 'número'],
    [{}, 'objeto'],
    [['/tmp'], 'array'],
    ['/com\0nulo', 'byte nulo'],
    ['/'.padEnd(5000, 'a'), 'caminho longo demais'],
  ];
  for (const [value, label] of invalid) {
    rejects(() => validateRemotePath(value), /Caminho remoto inválido/, label);
  }
  ok(`caminho remoto aceita os validos e recusa ${invalid.length} invalidos`);
}

// --- nomes de um componente -------------------------------------------------
{
  assert.strictEqual(validateName('relatorio.txt'), 'relatorio.txt');
  assert.strictEqual(validateName('  com-espaco.md  '), 'com-espaco.md', 'espaços nas pontas saem');
  assert.strictEqual(validateName('.oculto'), '.oculto', 'arquivo oculto é um nome válido');
  assert.strictEqual(validateName('..doisPontosNoInicio'), '..doisPontosNoInicio');

  // O ponto central: um "nome" que contém separador ou é a entrada especial
  // permitiria escapar da pasta mostrada na interface.
  const invalid = [
    ['..', 'pasta acima'],
    ['.', 'pasta atual'],
    ['../../etc/passwd', 'travessia explícita'],
    ['sub/arquivo', 'separador no meio'],
    ['/absoluto', 'separador no início'],
    ['termina/', 'separador no fim'],
    ['com\0nulo', 'byte nulo'],
    ['   ', 'só espaços'],
    ['', 'vazio'],
    ['a'.repeat(256), '256 caracteres'],
    [null, 'null'],
    [42, 'número'],
    [{}, 'objeto'],
  ];
  for (const [value, label] of invalid) {
    rejects(() => validateName(value), /inválido|Informe um nome/i, label);
  }
  ok(`nome recusa ${invalid.length} casos, travessia de diretorio incluida`);
}

// --- caminhos locais (vêm do processo principal, nunca do Renderer) ---------
{
  const absolute = process.platform === 'win32' ? 'C:\\Users\\a\\arquivo.txt' : '/home/a/arquivo.txt';
  assert.strictEqual(validateLocalPath(absolute), absolute);

  for (const [value, label] of [
    ['relativo/arquivo.txt', 'relativo'],
    ['', 'vazio'],
    [null, 'null'],
    [42, 'número'],
  ]) {
    rejects(() => validateLocalPath(value), /Caminho local inválido/, label);
  }
  ok('caminho local exige absoluto');
}

// --- junção e pasta acima ---------------------------------------------------
{
  assert.strictEqual(joinRemote('/home', 'a.txt'), '/home/a.txt');
  assert.strictEqual(joinRemote('/home/', 'a.txt'), '/home/a.txt', 'não duplica a barra');
  assert.strictEqual(joinRemote('/', 'a.txt'), '/a.txt');

  assert.strictEqual(parentOf('/home/deploy/app'), '/home/deploy');
  assert.strictEqual(parentOf('/home'), '/');
  assert.strictEqual(parentOf('/home/'), '/', 'barra no fim é ignorada');
  assert.strictEqual(parentOf('/'), null, 'a raiz não tem pasta acima');
  assert.strictEqual(parentOf('relativo'), null);
  ok('juncao de caminhos e pasta acima corretos');
}

// --- tradução dos códigos de status ----------------------------------------
{
  const cases = [
    [STATUS_CODE.NO_SUCH_FILE, /não existe/],
    [STATUS_CODE.PERMISSION_DENIED, /Sem permissão/],
    [STATUS_CODE.OP_UNSUPPORTED, /não suporta/],
    [STATUS_CODE.CONNECTION_LOST, /conexão.*perdida/i],
    [STATUS_CODE.NO_CONNECTION, /conexão.*perdida/i],
  ];
  for (const [code, pattern] of cases) {
    const err = Object.assign(new Error('texto cru do protocolo'), { code });
    assert.match(describeError(err, '/tmp/x'), pattern, `código ${code}`);
  }

  // O caminho aparece na mensagem, para o usuário saber de qual item se trata.
  const err = Object.assign(new Error('x'), { code: STATUS_CODE.NO_SUCH_FILE });
  assert.match(describeError(err, '/etc/faltando'), /\/etc\/faltando/);

  // Erro sem código conhecido mantém a mensagem original.
  assert.strictEqual(describeError(new Error('socket hang up')), 'socket hang up');
  assert.match(describeError(null), /Erro desconhecido/);
  ok('codigos de status viram mensagens acionaveis');
}

// --- sem sessão, nada é feito ----------------------------------------------
(async () => {
  {
    const service = new SftpService();
    assert.strictEqual(service.available, false);

    for (const [label, fn] of [
      ['list', () => service.list('/tmp')],
      ['mkdir', () => service.mkdir('/tmp', 'nova')],
      ['rename', () => service.rename('/tmp/a', 'b')],
      ['remove', () => service.remove('/tmp/a')],
      ['exists', () => service.exists('/tmp/a')],
      ['download', () => service.download('/tmp/a', validateLocalPath(path.resolve('/tmp/a')))],
    ]) {
      await assert.rejects(fn, /Sem sessão SSH ativa|Caminho local inválido/, label);
    }
    ok('sem sessao SSH toda operacao e recusada');
  }

  // Validação acontece antes de qualquer I/O: mesmo com sessão, um nome com
  // travessia nunca chega ao protocolo.
  {
    const service = new SftpService();
    service.attach({ sftp: () => assert.fail('não deveria abrir canal SFTP') });

    await assert.rejects(() => service.mkdir('/home', '../fora'), /inválido/);
    await assert.rejects(() => service.rename('/home/a', 'sub/b'), /inválido/);
    await assert.rejects(() => service.list('\0'), /inválido/);
    await assert.rejects(() => service.remove('/'), /raiz não pode ser apagada/);
    await assert.rejects(() => service.rename('/', 'novo'), /raiz não pode ser renomeada/);
    ok('validacao roda antes de abrir o canal SFTP');
  }

  // Limite de transferências simultâneas: o contador é consultado antes de
  // qualquer trabalho, então o teste pode preenchê-lo diretamente.
  {
    const service = new SftpService();
    service.attach({});
    for (let i = 0; i < MAX_TRANSFERS; i++) {
      service.transfers.set(i, { id: i });
    }
    await assert.rejects(
      () => service.download('/tmp/a', path.resolve('/tmp/b')),
      new RegExp(`Já há ${MAX_TRANSFERS} transferências`)
    );
    ok(`limite de ${MAX_TRANSFERS} transferencias simultaneas respeitado`);
  }

  // cancel() de um id inexistente não lança.
  {
    const service = new SftpService();
    assert.strictEqual(service.cancel(999), false);
    assert.deepStrictEqual(service.list_transfers(), []);
    ok('cancelar id inexistente devolve false');
  }

  // detach de um cliente antigo não derruba a sessão atual (mesmo cuidado do
  // PortForwarder: o `close` de uma conexão anterior chega atrasado).
  {
    const service = new SftpService();
    const atual = { id: 'atual' };
    service.attach(atual);
    service.detach({ id: 'antigo' });
    assert.strictEqual(service.client, atual, 'cliente atual preservado');
    service.detach(atual);
    assert.strictEqual(service.client, null);
    ok('detach de cliente antigo nao derruba a sessao atual');
  }

  console.log(`\n${passed} grupos de teste passaram.`);
})().catch((err) => {
  console.error('\nFALHOU:', err);
  process.exit(1);
});
