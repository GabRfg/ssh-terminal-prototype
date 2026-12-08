// Conexões salvas: validação, o que vai parar no disco e o que o Renderer
// chega a ver. Em Node puro, com uma cifra falsa no lugar do safeStorage.
//
// A cifra falsa é deliberadamente reversível e reconhecível no arquivo — o
// que importa aqui não é a força do algoritmo (essa é do sistema
// operacional), e sim que a senha em claro NUNCA apareça no JSON e NUNCA
// saia por um canal que o Renderer alcança.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const base = path.join(__dirname, '..', 'src', 'main');
const { ProfileStore, validate, NO_SECRETS, MAX_PROFILES } = require(path.join(base, 'profile-store'));

const { makeTmp: tmp } = require('./helpers/tmp');

let passed = 0;
function ok(name) {
  passed++;
  console.log(`  ok  ${name}`);
}

/** Cifra falsa: inverte os bytes e prefixa, para dar para ver no arquivo. */
function fakeSecrets({ available = true, reason = null, rotate = false } = {}) {
  const calls = { encrypt: 0, decrypt: 0 };
  return {
    calls,
    reason,
    async available() {
      return available;
    },
    async encrypt(text) {
      calls.encrypt++;
      if (!available) throw new Error('indisponível');
      return Buffer.concat([Buffer.from('ENC:'), Buffer.from(text, 'utf8').reverse()]);
    },
    async decrypt(buf) {
      calls.decrypt++;
      if (!available) throw new Error('indisponível');
      const body = buf.subarray(4);
      if (!buf.subarray(0, 4).equals(Buffer.from('ENC:'))) throw new Error('blob estranho');
      return { value: Buffer.from(body).reverse().toString('utf8'), shouldReEncrypt: rotate };
    },
  };
}

function newStore(opts) {
  const dir = tmp('profiles-');
  const storePath = path.join(dir, 'profiles.json');
  return { store: new ProfileStore({ storePath, ...opts }), storePath };
}

const SAMPLE = { name: 'VPS', host: '192.168.1.10', port: 22, username: 'deploy' };

(async () => {
  // --- validação ----------------------------------------------------------
  {
    const valido = validate({ host: 'servidor.com', port: '2222', username: 'deploy' });
    assert.deepStrictEqual(valido, {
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

  // --- o objeto salvo é montado do zero -----------------------------------
  {
    const { store, storePath } = newStore({ secrets: fakeSecrets() });
    // Alguém tentando injetar um segredo já cifrado, ou campos a mais.
    await store.save({ ...SAMPLE, secret: 'ENC:injetado', admin: true, lastUsedAt: '2099-01-01' });

    const disco = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    const p = disco.profiles[0];
    assert.strictEqual(p.secret, null, 'o segredo injetado foi ignorado');
    assert.strictEqual(p.admin, undefined, 'campo estranho não foi gravado');
    assert.strictEqual(p.lastUsedAt, null, 'lastUsedAt não vem do Renderer');
    assert.deepStrictEqual(Object.keys(p).sort(),
      ['host', 'id', 'lastUsedAt', 'name', 'port', 'secret', 'username'].sort());
    ok('campos a mais vindos do Renderer são descartados, segredo incluso');
  }

  // --- a senha nunca aparece em claro no disco ----------------------------
  {
    const { store, storePath } = newStore({ secrets: fakeSecrets() });
    const SENHA = 'senha-secreta-123';
    await store.save({ ...SAMPLE, savePassword: true, password: SENHA });

    const bruto = fs.readFileSync(storePath, 'utf8');
    assert.ok(!bruto.includes(SENHA), 'a senha em claro está no arquivo');
    assert.ok(bruto.includes('"secret"'), 'o segredo cifrado deveria estar lá');

    // E o que está lá é mesmo o resultado da cifra.
    const guardado = Buffer.from(JSON.parse(bruto).profiles[0].secret, 'base64');
    assert.ok(guardado.subarray(0, 4).equals(Buffer.from('ENC:')), 'passou pela cifra');
    ok('a senha vai cifrada para o disco, nunca em claro');
  }

  // --- o Renderer nunca recebe o segredo ----------------------------------
  {
    const { store } = newStore({ secrets: fakeSecrets() });
    const salvo = await store.save({ ...SAMPLE, savePassword: true, password: 'abc' });

    for (const visao of [salvo, (await store.list())[0], await store.get(salvo.id)]) {
      assert.strictEqual(visao.hasPassword, true);
      assert.strictEqual(visao.secret, undefined, 'segredo vazou para a visão pública');
      assert.strictEqual(visao.password, undefined, 'senha vazou para a visão pública');
      assert.deepStrictEqual(Object.keys(visao).sort(),
        ['hasPassword', 'host', 'id', 'lastUsedAt', 'name', 'port', 'username'].sort());
    }
    ok('a visão pública tem hasPassword e nada do segredo');
  }

  // --- credentials() devolve a senha, e só ele ----------------------------
  {
    const { store } = newStore({ secrets: fakeSecrets() });
    const salvo = await store.save({ ...SAMPLE, savePassword: true, password: 'senha-1' });

    const cred = await store.credentials(salvo.id);
    assert.deepStrictEqual(cred, {
      host: '192.168.1.10', port: 22, username: 'deploy', password: 'senha-1',
    });

    // E a chamada marca o uso, para a lista ordenar por último usado.
    assert.ok((await store.get(salvo.id)).lastUsedAt, 'lastUsedAt preenchido');
    await assert.rejects(() => store.credentials('não-existe'), /não encontrado/);
    ok('credentials() decifra a senha e marca o último uso');
  }

  // --- sem "salvar senha", o segredo anterior é apagado -------------------
  {
    const { store, storePath } = newStore({ secrets: fakeSecrets() });
    const salvo = await store.save({ ...SAMPLE, savePassword: true, password: 'senha-1' });
    assert.strictEqual(salvo.hasPassword, true);

    const sem = await store.save({ ...SAMPLE, id: salvo.id, savePassword: false });
    assert.strictEqual(sem.hasPassword, false);
    assert.strictEqual(JSON.parse(fs.readFileSync(storePath, 'utf8')).profiles[0].secret, null);
    assert.strictEqual((await store.credentials(salvo.id)).password, undefined);
    ok('desmarcar "salvar senha" apaga o segredo, não só deixa de atualizar');
  }

  // --- salvar de novo sem digitar a senha mantém a que estava -------------
  {
    const { store } = newStore({ secrets: fakeSecrets() });
    const salvo = await store.save({ ...SAMPLE, savePassword: true, password: 'senha-1' });

    const renomeado = await store.save({ ...SAMPLE, id: salvo.id, name: 'Produção', savePassword: true });
    assert.strictEqual(renomeado.name, 'Produção');
    assert.strictEqual(renomeado.hasPassword, true);
    assert.strictEqual((await store.credentials(salvo.id)).password, 'senha-1');
    ok('editar o perfil sem digitar senha preserva a guardada');
  }

  // --- mudar o destino descarta a senha -----------------------------------
  //
  // A senha era daquele servidor. Mantê-la ao trocar host, porta ou usuário
  // significaria enviá-la para um destino que nunca a recebeu.
  {
    for (const [campo, valor] of [['host', 'outro.com'], ['port', 2222], ['username', 'root']]) {
      const { store } = newStore({ secrets: fakeSecrets() });
      const salvo = await store.save({ ...SAMPLE, savePassword: true, password: 'senha-1' });

      const mudado = await store.save({ ...SAMPLE, id: salvo.id, [campo]: valor, savePassword: true });
      assert.strictEqual(mudado.hasPassword, false, `mudar ${campo} deveria descartar a senha`);
      assert.strictEqual((await store.credentials(salvo.id)).password, undefined);
    }
    ok('trocar host, porta ou usuário descarta a senha guardada');
  }

  // --- cifra indisponível -------------------------------------------------
  {
    const { store, storePath } = newStore({
      secrets: fakeSecrets({ available: false, reason: 'nenhum chaveiro na sessão.' }),
    });
    assert.strictEqual(await store.encryptionAvailable(), false);

    await assert.rejects(
      () => store.save({ ...SAMPLE, savePassword: true, password: 'abc' }),
      /nenhum chaveiro na sessão/
    );
    assert.ok(!fs.existsSync(storePath), 'nada foi gravado');

    // Mas o perfil sem senha continua funcionando.
    const semSenha = await store.save({ ...SAMPLE, savePassword: false });
    assert.strictEqual(semSenha.hasPassword, false);
    assert.strictEqual((await store.list()).length, 1);
    ok('sem cifra, o perfil salva sem senha e a tentativa com senha é recusada');
  }

  // --- o adaptador padrão não guarda senha nenhuma ------------------------
  {
    const { store } = newStore({ secrets: NO_SECRETS });
    assert.strictEqual(await store.encryptionAvailable(), false);
    await assert.rejects(() => store.save({ ...SAMPLE, savePassword: true, password: 'x' }), /cifra/);
    ok('sem adaptador injetado, guardar senha é recusado por padrão');
  }

  // --- segredo de outra máquina: perde a senha, não a conexão -------------
  {
    const { store, storePath } = newStore({ secrets: fakeSecrets() });
    const salvo = await store.save({ ...SAMPLE, savePassword: true, password: 'senha-1' });

    // Simula o arquivo vindo de outro usuário do sistema: o blob não decifra.
    const disco = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    disco.profiles[0].secret = Buffer.from('lixo de outra maquina').toString('base64');
    fs.writeFileSync(storePath, JSON.stringify(disco));

    const outro = new ProfileStore({ storePath, secrets: fakeSecrets() });
    const cred = await outro.credentials(salvo.id);
    assert.strictEqual(cred.password, undefined, 'sem senha');
    assert.strictEqual(cred.host, '192.168.1.10', 'o resto do perfil sobrevive');
    assert.strictEqual((await outro.get(salvo.id)).hasPassword, false, 'e o estado foi corrigido');
    ok('segredo que não decifra some sozinho, o perfil continua utilizável');
  }

  // --- chave rotacionada: regrava o segredo -------------------------------
  {
    const secrets = fakeSecrets({ rotate: true });
    const { store } = newStore({ secrets });
    const salvo = await store.save({ ...SAMPLE, savePassword: true, password: 'senha-1' });
    const antes = secrets.calls.encrypt;

    const cred = await store.credentials(salvo.id);
    assert.strictEqual(cred.password, 'senha-1');
    assert.strictEqual(secrets.calls.encrypt, antes + 1, 'regravou com a chave nova');
    ok('shouldReEncrypt do safeStorage faz o segredo ser regravado');
  }

  // --- persistência, listagem e remoção -----------------------------------
  {
    const { store, storePath } = newStore({ secrets: fakeSecrets() });
    const a = await store.save({ ...SAMPLE, name: 'Beta', savePassword: true, password: 'x' });
    const b = await store.save({ ...SAMPLE, name: 'Alfa', host: 'outro.com' });

    // Ordem sem uso: alfabética.
    assert.deepStrictEqual((await store.list()).map((p) => p.name), ['Alfa', 'Beta']);

    // Depois de usar, o mais recente vem primeiro.
    await store.credentials(a.id);
    assert.deepStrictEqual((await store.list()).map((p) => p.name), ['Beta', 'Alfa']);

    // E tudo sobrevive a um store novo sobre o mesmo arquivo.
    const recarregado = new ProfileStore({ storePath, secrets: fakeSecrets() });
    assert.deepStrictEqual((await recarregado.list()).map((p) => p.name), ['Beta', 'Alfa']);
    assert.strictEqual((await recarregado.credentials(a.id)).password, 'x');

    assert.strictEqual(await recarregado.remove(b.id), true);
    assert.strictEqual(await recarregado.remove(b.id), false, 'remover de novo é no-op');
    assert.deepStrictEqual((await recarregado.list()).map((p) => p.name), ['Beta']);
    ok('perfis persistem, ordenam por último uso e somem ao remover');
  }

  // --- arquivo corrompido ou editado à mão --------------------------------
  {
    const dir = tmp('profiles-');
    const storePath = path.join(dir, 'profiles.json');

    fs.writeFileSync(storePath, '{{{ não é json');
    assert.deepStrictEqual(await new ProfileStore({ storePath }).list(), []);

    // Entrada inválida no meio some; as válidas ficam.
    fs.writeFileSync(storePath, JSON.stringify({
      version: 1,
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
    const { store } = newStore({ secrets: fakeSecrets() });
    for (let i = 0; i < MAX_PROFILES; i++) {
      await store.save({ ...SAMPLE, name: `P${i}` });
    }
    await assert.rejects(() => store.save({ ...SAMPLE, name: 'excedente' }), /Limite de/);

    // Editar um que já existe continua valendo no limite.
    const primeiro = (await store.list())[0];
    const editado = await store.save({ ...SAMPLE, id: primeiro.id, name: 'renomeado' });
    assert.strictEqual(editado.name, 'renomeado');
    assert.strictEqual((await store.list()).length, MAX_PROFILES);
    ok(`limite de ${MAX_PROFILES} perfis, sem travar a edição dos existentes`);
  }

  // --- permissão do arquivo -----------------------------------------------
  //
  // O que interessa é que grupo e outros não tenham acesso nenhum, e não o
  // valor exato: num diretório montado de outro sistema de arquivos (um
  // compartilhamento do Windows visto do Linux, por exemplo) o modo é
  // emulado e vira 0700 mesmo tendo sido pedido 0600.
  if (process.platform !== 'win32') {
    const { store, storePath } = newStore({ secrets: fakeSecrets() });
    await store.save({ ...SAMPLE, savePassword: true, password: 'x' });
    const mode = fs.statSync(storePath).mode & 0o777;
    assert.strictEqual(mode & 0o077, 0, `grupo/outros têm acesso: ${mode.toString(8)}`);
    ok('o arquivo não é legível por grupo nem por outros');
  }

  console.log(`\n${passed} grupos de teste passaram.`);
})().catch((err) => {
  console.error('\nFALHOU:', err);
  process.exit(1);
});
