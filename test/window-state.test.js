// Tamanho e posição da janela entre execuções.
//
// A parte que erra é a validação contra os monitores: uma posição gravada com
// dois monitores vira coordenada fora da tela quando o segundo é desconectado,
// e a janela abre invisível — sem barra de título para arrastar de volta. Em
// Node puro, porque `fitBounds` não depende do Electron.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const base = path.join(__dirname, '..', 'src', 'main');
const { WindowState, sanitizeBounds, fitBounds, MIN_WIDTH, MIN_HEIGHT } =
  require(path.join(base, 'window-state'));

const { makeTmp: tmp } = require('./helpers/tmp');

let passed = 0;
function ok(name) {
  passed++;
  console.log(`  ok  ${name}`);
}

const PRIMARIO = { x: 0, y: 0, width: 1920, height: 1040 };
const SECUNDARIO = { x: 1920, y: 0, width: 1920, height: 1040 };
const SALVO = { x: 100, y: 120, width: 1200, height: 800 };

(async () => {
  // --- normalização -------------------------------------------------------
  {
    assert.deepStrictEqual(sanitizeBounds(SALVO), SALVO);
    assert.deepStrictEqual(sanitizeBounds({ x: 1.6, y: 2.4, width: 1000.5, height: 700.4 }),
      { x: 2, y: 2, width: 1001, height: 700 }, 'arredonda');

    // Abaixo do mínimo da janela, sobe para o mínimo.
    const pequeno = sanitizeBounds({ x: 0, y: 0, width: 200, height: 100 });
    assert.strictEqual(pequeno.width, MIN_WIDTH);
    assert.strictEqual(pequeno.height, MIN_HEIGHT);

    for (const ruim of [
      null, undefined, 'x', 42, {},
      { x: 0, y: 0, width: 800 },
      { x: 'a', y: 0, width: 800, height: 600 },
      { x: 0, y: 0, width: NaN, height: 600 },
      { x: 0, y: 0, width: Infinity, height: 600 },
      { x: 0, y: 0, width: 999999, height: 600 },
    ]) {
      assert.strictEqual(sanitizeBounds(ruim), null, JSON.stringify(ruim));
    }
    ok('bounds normalizados, com mínimo de janela e lixo recusado');
  }

  // --- a posição ainda cabe nos monitores de agora ------------------------
  {
    assert.deepStrictEqual(fitBounds(SALVO, [PRIMARIO]), SALVO, 'dentro do primário');

    const noSegundo = { x: 2000, y: 100, width: 1000, height: 700 };
    assert.deepStrictEqual(fitBounds(noSegundo, [PRIMARIO, SECUNDARIO]), noSegundo);

    // O caso que motiva tudo: o monitor sumiu entre uma execução e outra.
    assert.strictEqual(fitBounds(noSegundo, [PRIMARIO]), null,
      'posição no monitor desconectado deve ser descartada');

    // Fora pela esquerda e por cima também somem.
    assert.strictEqual(fitBounds({ x: -1900, y: 100, width: 1000, height: 700 }, [PRIMARIO]), null);
    assert.strictEqual(fitBounds({ x: 100, y: -780, width: 1000, height: 700 }, [PRIMARIO]), null);
    ok('posição fora dos monitores atuais é descartada, dentro é mantida');
  }

  // --- sobreposição parcial ----------------------------------------------
  //
  // Uma janela mordendo a borda continua utilizável: dá para agarrar a barra
  // de título e arrastar. Uma que só mostra uma fatia de dois pixels, não.
  {
    const mordendo = { x: 1920 - 300, y: 100, width: 1000, height: 700 };
    assert.deepStrictEqual(fitBounds(mordendo, [PRIMARIO]), mordendo, '300px à vista servem');

    const quaseFora = { x: 1920 - 20, y: 100, width: 1000, height: 700 };
    assert.strictEqual(fitBounds(quaseFora, [PRIMARIO]), null, '20px à vista não servem');

    const baixoDemais = { x: 100, y: 1040 - 10, width: 1000, height: 700 };
    assert.strictEqual(fitBounds(baixoDemais, [PRIMARIO]), null, 'só a borda de cima à vista');
    ok('sobreposição parcial vale quando dá para arrastar a janela de volta');
  }

  // --- lista de monitores estranha ----------------------------------------
  {
    for (const areas of [null, undefined, [], 'x', [null], [{ x: 0 }], [{ x: 0, y: 0, width: NaN, height: 10 }]]) {
      assert.strictEqual(fitBounds(SALVO, areas), null, JSON.stringify(areas));
    }
    ok('sem monitor utilizável, deixa o Electron centralizar');
  }

  // --- gravação e leitura -------------------------------------------------
  {
    const storePath = path.join(tmp('winstate-'), 'window-state.json');
    const store = new WindowState({ storePath });

    // Arquivo ausente na primeira execução é o caso normal.
    assert.deepStrictEqual(await store.load([PRIMARIO]), { bounds: null, maximized: false });

    await store.save({ bounds: SALVO, maximized: true });
    const relido = new WindowState({ storePath });
    assert.deepStrictEqual(await relido.load([PRIMARIO]), { bounds: SALVO, maximized: true });

    // E o mesmo arquivo, com o monitor que o continha desconectado.
    const outro = new WindowState({ storePath });
    await outro.save({ bounds: { x: 2500, y: 10, width: 1000, height: 700 }, maximized: false });
    const semSegundo = new WindowState({ storePath });
    const { bounds, maximized } = await semSegundo.load([PRIMARIO]);
    assert.strictEqual(bounds, null, 'descarta a posição, não o arquivo');
    assert.strictEqual(maximized, false);
    ok('estado persiste e é revalidado contra os monitores na leitura');
  }

  // --- gravação recusa lixo em vez de corromper o arquivo -----------------
  {
    const storePath = path.join(tmp('winstate-'), 'window-state.json');
    const store = new WindowState({ storePath });

    await store.save({ bounds: { x: 'a', y: 0, width: 1, height: 2 }, maximized: false });
    assert.ok(!fs.existsSync(storePath), 'nada foi gravado');

    await store.save({ bounds: SALVO, maximized: false });
    assert.ok(fs.existsSync(storePath));
    ok('bounds inválidos não chegam ao disco');
  }

  // --- arquivo corrompido --------------------------------------------------
  {
    const storePath = path.join(tmp('winstate-'), 'window-state.json');
    fs.writeFileSync(storePath, '{{{ não é json');
    assert.deepStrictEqual(await new WindowState({ storePath }).load([PRIMARIO]),
      { bounds: null, maximized: false });

    fs.writeFileSync(storePath, JSON.stringify({ bounds: 'nada disso', maximized: 'talvez' }));
    assert.deepStrictEqual(await new WindowState({ storePath }).load([PRIMARIO]),
      { bounds: null, maximized: false }, 'maximized só vale se for o booleano true');
    ok('JSON corrompido ou editado à mão cai nos padrões');
  }

  console.log(`\n${passed} grupos de teste passaram.`);
})().catch((err) => {
  console.error('\nFALHOU:', err);
  process.exit(1);
});
