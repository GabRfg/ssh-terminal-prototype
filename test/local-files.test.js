// Painel local: regras de nome (file-names.js) e pastas autorizadas
// (local-files.js). Em Node puro, sobre pastas temporárias reais.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const base = path.join(__dirname, '..', 'src', 'main');
const { checkLocalName, displayName, isWithin, isSameOrWithin, nextFreeName } = require(path.join(base, 'file-names'));
const { LocalFiles } = require(path.join(base, 'local-files'));

let passed = 0;
function ok(name) {
  passed++;
  console.log(`  ok  ${name}`);
}

const { makeTmp: tmp } = require('./helpers/tmp');

(async () => {
  // --- nomes vindos do servidor ------------------------------------------------
  {
    const valid = ['relatorio.pdf', 'Relatório de Março.xlsx', '.bashrc', 'foto 🌄.jpg', 'console.log', 'COM10', 'a'.repeat(255)];
    for (const n of valid) assert.ok(checkLocalName(n).ok, n);

    const hostile = [
      ['../../Startup/x.bat', /separador/], ['..\\x', /separador/], ['..', /não são/],
      ['C:x.bat', /proibido/], ['foto.jpg:oculto.exe', /proibido/], ['a?b', /proibido/],
      ['config.', /termina/], ['config ', /termina/],
      ['CON', /reservado/], ['nul.txt', /reservado/], ['COM\u00B9', /reservado/], ['CON .txt', /reservado/],
      ['fatura\u202Efdp.exe', /direção/], ['a\nb', /controle/], ['a\u001Bb', /controle/],
      ['', /vazio/], ['a'.repeat(256), /255/], [null, /vazio/],
    ];
    for (const [n, re] of hostile) {
      const r = checkLocalName(n);
      assert.strictEqual(r.ok, false, JSON.stringify(n));
      assert.match(r.reason, re, `${JSON.stringify(n)} -> ${r.reason}`);
    }
    assert.strictEqual(displayName('fatura\u202Efdp.exe'), 'fatura⟨U+202E⟩fdp.exe');
    ok(`${valid.length} nomes validos e ${hostile.length} hostis classificados`);
  }

  {
    assert.ok(isWithin('C:\\Users\\a\\dl', 'c:\\users\\A\\DL\\x', 'win32'));
    assert.ok(!isWithin('C:\\Users\\a\\dl', 'C:\\Users\\a\\dl2\\x', 'win32'));
    assert.ok(!isWithin('/a/b', '/a/b', 'linux'));
    assert.ok(isSameOrWithin('/a/b', '/a/b', 'linux'));
    assert.ok(!isSameOrWithin('/a/b', '/a/b/../c', 'linux'));
    assert.strictEqual(nextFreeName('rel.pdf', (n) => n === 'rel (1).pdf'), 'rel (2).pdf');
    ok('contencao (maiusculas no Windows, prefixo irmao) e nome livre');
  }

  // --- pastas autorizadas --------------------------------------------------------
  const home = tmp('lf-home-');
  const work = path.join(home, 'projetos');
  fs.mkdirSync(path.join(work, 'src'), { recursive: true });
  fs.writeFileSync(path.join(work, 'README.md'), '# oi');
  fs.writeFileSync(path.join(work, 'src', 'app.js'), 'x');
  fs.mkdirSync(path.join(work, '.ssh'));
  fs.writeFileSync(path.join(work, '.ssh', 'id_ed25519'), 'CHAVE');
  const outside = path.join(home, 'segredos');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'senha.txt'), 'nao pode sair');
  // Junction dentro da pasta autorizada apontando para fora dela.
  fs.symlinkSync(outside, path.join(work, 'atalho'), 'junction');

  const store = path.join(tmp('lf-store-'), 'roots.json');
  const lf = new LocalFiles({ storePath: store });

  {
    await assert.rejects(lf.list(work), /fora das pastas autorizadas/, 'sem pasta autorizada, nada');
    const root = await lf.addRoot(work);
    assert.strictEqual(root, fs.realpathSync(work));
    assert.deepStrictEqual(await new LocalFiles({ storePath: store }).listRoots(), [root], 'persistido');

    await assert.rejects(lf.addRoot(path.parse(work).root), /raiz do disco/);
    await assert.rejects(lf.addRoot(path.join(work, '.ssh')), /protegido/);
    await assert.rejects(lf.addRoot(path.join(work, 'README.md')), /não um arquivo/);
    await assert.rejects(lf.addRoot('relativo'), /inválida/);
    ok('autorizar: persiste, recusa raiz do disco, local protegido, arquivo e relativo');
  }

  {
    const listing = await lf.list(work);
    assert.strictEqual(listing.parent, null, 'nao sobe acima da pasta autorizada');
    const byName = Object.fromEntries(listing.entries.map((e) => [e.name, e]));
    assert.strictEqual(byName.src.type, 'dir');
    assert.strictEqual(byName['README.md'].size, 4);
    assert.strictEqual(byName.atalho.type, 'link', 'junction aparece como link');
    assert.ok(byName['.ssh'].blocked, '.ssh marcada como protegida');

    const sub = await lf.list(path.join(work, 'src'));
    assert.strictEqual(sub.parent, fs.realpathSync(work));
    ok('listagem: tipos, tamanho, link marcado, .ssh protegida e limite de subida');
  }

  {
    await assert.rejects(lf.list(home), /fora das pastas autorizadas/);
    await assert.rejects(lf.list(path.join(work, '..', 'segredos')), /fora das pastas autorizadas/);
    await assert.rejects(lf.list(path.join(work, 'atalho')), /link que leva para fora/);
    await assert.rejects(lf.fileForUpload(path.join(work, 'atalho', 'senha.txt')), /link que leva para fora/);
    await assert.rejects(lf.fileForUpload(path.join(work, '.ssh', 'id_ed25519')), /bloqueado/);
    await assert.rejects(lf.list('C:\\Windows'), /inválido|fora/);
    await assert.rejects(lf.list('/etc'), /fora/);
    ok('fora da pasta, .., junction para fora e .ssh: todos recusados');
  }

  {
    const { files, dirs, skipped } = await lf.walk(fs.realpathSync(work));
    assert.deepStrictEqual(files.map((f) => f.rel.join('/')).sort(), ['README.md', 'src/app.js']);
    assert.deepStrictEqual(dirs.map((d) => d.join('/')), ['src']);
    const reasons = Object.fromEntries(skipped.map((s) => [s.name, s.reason]));
    assert.match(reasons.atalho, /junction/);
    assert.match(reasons['.ssh'], /protegido/);
    ok('walk para envio: nao segue junction e pula .ssh');
  }

  {
    const dest = await lf.destination(work, ['sub', 'x.txt']);
    assert.strictEqual(dest, path.join(work, 'sub', 'x.txt'));
    for (const bad of [['..', 'x'], ['../../x'], ['CON'], ['a:b'], ['fatura\u202Efdp.exe'], ['.ssh']]) {
      await assert.rejects(lf.destination(work, bad), /inseguro|protegido|escaparia/, bad.join('|'));
    }
    ok('destino de download: nomes hostis recusados');
  }

  {
    const made = await lf.mkdir(work, ' nova ');
    assert.ok(fs.statSync(made).isDirectory());
    await assert.rejects(lf.mkdir(work, 'nova'), /Já existe/);
    await assert.rejects(lf.mkdir(work, '../fora'), /inseguro/);
    const renamed = await lf.rename(made, 'renomeada');
    assert.ok(fs.existsSync(renamed));
    await assert.rejects(lf.rename(work, 'x'), /pasta autorizada/);
    await assert.rejects(lf.forRemoval(work), /pasta autorizada/);
    assert.strictEqual(await lf.forRemoval(renamed), renamed);
    ok('criar, renomear e preparar remocao dentro da pasta autorizada');
  }

  {
    assert.strictEqual(await lf.removeRoot(fs.realpathSync(work)), true);
    await assert.rejects(lf.list(work), /fora das pastas autorizadas/);
    // Arquivo de pastas editado à mão com algo proibido: ignorado na leitura.
    fs.writeFileSync(store, JSON.stringify({ roots: [path.parse(work).root, path.join(work, '.ssh'), work] }));
    assert.deepStrictEqual(await new LocalFiles({ storePath: store }).listRoots(), [fs.realpathSync(work)]);
    ok('remover autorizacao e revalidar arquivo editado a mao');
  }

  fs.rmSync(home, { recursive: true, force: true });
  console.log(`\n${passed} grupos de teste passaram.`);
})().catch((err) => {
  console.error('\nFALHOU:', err);
  process.exit(1);
});
