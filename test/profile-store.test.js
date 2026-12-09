// Conexões salvas: validação, persistência e — o ponto principal — que
// nenhuma senha chega ao disco, nem quando alguém manda uma.
//
// Não há cifra para testar aqui: a senha não é gravada, por decisão. O que
// se verifica é que o objeto persistido é montado a partir dos campos
// validados, e não copiado do que chegou.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const base = path.join(__dirname, '..', 'src', 'main');
const { ProfileStore, validate, MAX_PROFILES } = require(path.join(base, 'profile-store'));

const { makeTmp: tmp } = require('./helpers/tmp');

let passed = 0;
function ok(name) {
  passed++;
  console.log(`  ok  ${name}`);
}

function newStore() {
  const storePath = path.join(tmp('profiles-'), 'profiles.json');
  return { store: new ProfileStore({ storePath }), storePath };
}

const SAMPLE = { name: 'VPS', host: '192.168.1.10', port: 22, username: 'deploy' };

(async () => {
  // --- validação ----------------------------------------------------------
  {
    assert.deepStrictEqual(validate({ host: 'servidor.com', port: '2222', username: 'deploy' }), {
      name: 'deploy@servidor.com', host: 'servidor.com', port: 2222, username: 'deploy',
    });

    const invalidos = [
      [{ host: '', port: 22, username: 'a' }, /Informe o host/],
      [{ host: 'a b', port: 22, username: 'a' }, /Host inválido/],
      [{ host: 'a'.repeat(254), port: 22, username: 'a' }, /Host inválido/],
      [{ host: 'x', port: 0, username: 'a' }, /porta/],
      [{ host: 'x', port: 70000, username: 'a' }, /porta/],
      [{ host: 'x', port: 'abc', username: 'a' }, /porta/],
      [{ host: 'x', port: 22, username: '' }, /Informe o usuário/],
      [{ host: 'x', port: 22, username: 'com espaço' }, /Usuário inválido/],
      [{ host: 'x', port: 22, username: '../root' }, /Usuário inválido/],
      [{ host: 'x', port: 22, username: 'a', name: 'nome\u0000ruim' }, /controle/],
      [null, /Perfil inválido/],
      ['string', /Perfil inválido/],
    ];
    for (const [entrada, padrao] of invalidos) {
      assert.throws(() => validate(entrada), padrao, JSON.stringify(entrada));
    }
    ok(`validação aceita os casos válidos e recusa ${invalidos.length} inválidos`);
  }

  // --- nenhuma senha chega ao disco ---------------------------------------
  //
  // O objeto gravado é montado do zero: `password`, `secret` e qualquer
  // outro campo vindo junto ficam de fora em vez de serem persistidos.
  {
    const { store, storePath } = newStore();
    const SENHA = 'senha-secreta-123';

    const salvo = await store.save({
      ...SAMPLE,
      password: SENHA,
      savePassword: true,
      secret: 'ENC:qualquer-coisa',
      admin: true,
    });

    const bruto = fs.readFileSync(storePath, 'utf8');
    assert.ok(!bruto.includes(SENHA), 'a senha foi parar no arquivo');
    assert.ok(!bruto.includes('secret'), 'sobrou campo de segredo no arquivo');
    assert.ok(!bruto.includes('password'), 'sobrou campo de senha no arquivo');

    const noDisco = JSON.parse(bruto).profiles[0];
    assert.deepStrictEqual(Object.keys(noDisco).sort(), ['host', 'id', 'name', 'port', 'username']);
    assert.deepStrictEqual(Object.keys(salvo).sort(), ['host', 'id', 'name', 'port', 'username']);
    ok('senha e campos extras enviados junto são descartados, não gravados');
  }

  // --- nada no store devolve senha ----------------------------------------
  {
    const { store } = newStore();
    const salvo = await store.save({ ...SAMPLE, password: 'abc' });

    for (const visao of [salvo, (await store.list())[0], await store.get(salvo.id)]) {
      assert.strictEqual(visao.password, undefined);
      assert.strictEqual(visao.secret, undefined);
      assert.strictEqual(visao.hasPassword, undefined, 'não existe mais noção de senha guardada');
    }
    assert.strictEqual(typeof store.credentials, 'undefined', 'credentials() não deve existir');
    ok('nenhuma leitura do store devolve senha, em nenhuma forma');
  }

  // --- arquivo de uma versão anterior que guardava senha ------------------
  //
  // Atualizar o app não pode deixar o segredo antigo no disco para sempre.
  {
    const storePath = path.join(tmp('profiles-'), 'profiles.json');
    fs.writeFileSync(storePath, JSON.stringify({
      version: 1,
      profiles: [{ id: 'antigo', ...SAMPLE, secret: 'ENC:segredo-da-versao-antiga', lastUsedAt: null }],
    }));

    const store = new ProfileStore({ storePath });
    const lido = (await store.list())[0];
    assert.deepStrictEqual(Object.keys(lido).sort(), ['host', 'id', 'name', 'port', 'username']);
    assert.strictEqual(lido.id, 'antigo', 'o perfil em si sobrevive');

    // E some do arquivo na primeira gravação.
    await store.save({ ...SAMPLE, id: 'antigo', name: 'VPS renomeado' });
    const bruto = fs.readFileSync(storePath, 'utf8');
    assert.ok(!bruto.includes('segredo-da-versao-antiga'), 'o segredo antigo continua no arquivo');
    assert.ok(!bruto.includes('secret'), 'o campo secret continua no arquivo');
    ok('segredo de uma versão anterior é ignorado na leitura e apagado na gravação');
  }

  // --- persistência, listagem, edição e remoção ---------------------------
  {
    const { store, storePath } = newStore();
    const a = await store.save({ ...SAMPLE, name: 'Beta' });
    const b = await store.save({ ...SAMPLE, name: 'Alfa', host: 'outro.com' });

    assert.deepStrictEqual((await store.list()).map((p) => p.name), ['Alfa', 'Beta']);

    // Editar mantém o id e troca os campos.
    const editado = await store.save({ ...SAMPLE, id: a.id, name: 'Beta 2', port: 2222 });
    assert.strictEqual(editado.id, a.id);
    assert.strictEqual(editado.port, 2222);
    assert.strictEqual((await store.list()).length, 2, 'editar não cria outro');

    // E tudo sobrevive a um store novo sobre o mesmo arquivo.
    const recarregado = new ProfileStore({ storePath });
    assert.deepStrictEqual((await recarregado.list()).map((p) => p.name), ['Alfa', 'Beta 2']);

    assert.strictEqual(await recarregado.remove(b.id), true);
    assert.strictEqual(await recarregado.remove(b.id), false, 'remover de novo é no-op');
    assert.deepStrictEqual((await recarregado.list()).map((p) => p.name), ['Beta 2']);
    ok('perfis persistem, ordenam por nome, editam no lugar e somem ao remover');
  }

  // --- arquivo corrompido ou editado à mão --------------------------------
  {
    const storePath = path.join(tmp('profiles-'), 'profiles.json');

    fs.writeFileSync(storePath, '{{{ não é json');
    assert.deepStrictEqual(await new ProfileStore({ storePath }).list(), []);

    fs.writeFileSync(storePath, JSON.stringify({
      version: 2,
      profiles: [
        { id: '1', name: 'Boa', host: 'ok.com', port: 22, username: 'deploy' },
        { id: '2', name: 'Ruim', host: 'host inválido', port: 22, username: 'deploy' },
        { id: '3', name: 'Porta ruim', host: 'ok.com', port: 99999, username: 'deploy' },
      ],
    }));
    assert.deepStrictEqual((await new ProfileStore({ storePath }).list()).map((p) => p.name), ['Boa']);
    ok('JSON corrompido vira lista vazia; entrada inválida some sem derrubar o resto');
  }

  // --- limite de perfis ---------------------------------------------------
  {
    const { store } = newStore();
    for (let i = 0; i < MAX_PROFILES; i++) {
      await store.save({ ...SAMPLE, name: `P${String(i).padStart(2, '0')}` });
    }
    await assert.rejects(() => store.save({ ...SAMPLE, name: 'excedente' }), /Limite de/);

    const primeiro = (await store.list())[0];
    const editado = await store.save({ ...SAMPLE, id: primeiro.id, name: 'renomeado' });
    assert.strictEqual(editado.name, 'renomeado');
    assert.strictEqual((await store.list()).length, MAX_PROFILES);
    ok(`limite de ${MAX_PROFILES} perfis, sem travar a edição dos existentes`);
  }

  // --- permissão do arquivo -----------------------------------------------
  //
  // O que interessa é que grupo e outros não tenham acesso, e não o valor
  // exato: num diretório montado de outro sistema de arquivos o modo é
  // emulado e vira 0700 mesmo tendo sido pedido 0600.
  if (process.platform !== 'win32') {
    const { store, storePath } = newStore();
    await store.save(SAMPLE);
    const mode = fs.statSync(storePath).mode & 0o777;
    assert.strictEqual(mode & 0o077, 0, `grupo/outros têm acesso: ${mode.toString(8)}`);
    ok('o arquivo não é legível por grupo nem por outros');
  }

  console.log(`\n${passed} grupos de teste passaram.`);
})().catch((err) => {
  console.error('\nFALHOU:', err);
  process.exit(1);
});
