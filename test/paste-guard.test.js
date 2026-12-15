// Classificação de colagens e o fluxo que pede confirmação.
const assert = require('assert');
const { describePaste, pasteFlow, MAX_PASTE_CHARS } = require('../src/main/paste-guard');

let passed = 0;
function ok(name) {
  passed++;
  console.log(`  ok  ${name}`);
}

/* ------------------------------------------------------- classificação */

{
  for (const vazio of ['', null, undefined, 42]) {
    assert.strictEqual(describePaste(vazio).kind, 'empty', String(vazio));
  }
  ok('área de transferência vazia, ou que não é texto, não gera colagem');
}

{
  const info = describePaste('ls -la /var/log');
  assert.strictEqual(info.kind, 'safe');
  assert.deepStrictEqual(info.reasons, []);
  assert.strictEqual(info.lines, 1);
  ok('uma linha sem quebra passa direto');
}

{
  // O caso clássico: o site copia o comando com o Enter junto.
  const info = describePaste('sudo rm -rf /tmp/cache\n');
  assert.strictEqual(info.kind, 'risky');
  assert.deepStrictEqual(info.reasons, ['trailing']);
  assert.strictEqual(info.lines, 1);
  assert.ok(/executado\s+imediatamente/.test(info.detail), 'explica que executa sozinho');
  assert.ok(info.message.includes('comando?'), 'singular na pergunta');
  ok('quebra de linha no fim é tratada como execução imediata');
}

{
  const info = describePaste('cd /opt\nmake clean\nmake -j4\n');
  assert.strictEqual(info.kind, 'risky');
  assert.ok(info.reasons.includes('multiline'));
  assert.strictEqual(info.lines, 3, 'conta comandos, não segmentos vazios');
  assert.ok(info.message.includes('3 comandos'), 'o número aparece na pergunta');
  assert.ok(info.detail.includes('make -j4'), 'o preview mostra o que será enviado');
  ok('várias linhas contam comandos e aparecem no aviso');
}

{
  // \r sozinho não renderiza, e o shell trata como Enter.
  const info = describePaste('whoami\rid');
  assert.strictEqual(info.kind, 'risky');
  assert.ok(info.reasons.includes('multiline'), 'CR sozinho conta como quebra');
  ok('CR sem LF também dispara o aviso');
}

{
  const info = describePaste('echo oi\u001b[2Jmalicioso');
  assert.strictEqual(info.kind, 'risky');
  assert.ok(info.reasons.includes('control'));
  assert.ok(!info.preview.includes('\u001b'), 'o ESC não vai cru para o diálogo');
  assert.ok(info.preview.includes('⟨U+001B⟩'), 'aparece visível');
  ok('sequência de escape é sinalizada e neutralizada no preview');
}

{
  const info = describePaste('echo ‮fdp.exe');
  assert.strictEqual(info.kind, 'risky');
  assert.ok(info.reasons.includes('bidi'));
  assert.ok(info.preview.includes('⟨U+202E⟩'), 'o caractere de inversão fica à vista');
  ok('inversão de direção é sinalizada — o aviso não pode ser enganado');
}

{
  const muitas = Array.from({ length: 50 }, (_, i) => `echo linha${i}`).join('\n');
  const info = describePaste(muitas);
  assert.strictEqual(info.kind, 'risky');
  assert.ok(info.truncated, 'marca que foi cortado');
  assert.ok(info.detail.includes('50 linhas no total'), 'informa o total');
  assert.ok(!info.preview.includes('linha40'), 'o preview não traz tudo');
  ok('colagem longa mostra o começo e informa quantas linhas são');
}

{
  const info = describePaste('x'.repeat(MAX_PASTE_CHARS + 1));
  assert.strictEqual(info.kind, 'too-large');
  assert.ok(info.detail.includes('aba Arquivos'), 'aponta o caminho certo');
  ok('acima do limite é recusa, não pergunta');
}

/* --------------------------------------------------------------- fluxo */

function io(overrides = {}) {
  const chamadas = { confirmou: 0, enviado: null };
  return {
    chamadas,
    args: {
      readClipboard: () => 'ls -la',
      warn: true,
      confirm: () => { chamadas.confirmou++; return true; },
      send: (t) => { chamadas.enviado = t; },
      ...overrides,
    },
  };
}

(async () => {
  {
    const { chamadas, args } = io();
    const r = await pasteFlow(args);
    assert.strictEqual(r.sent, true);
    assert.strictEqual(r.reason, 'safe');
    assert.strictEqual(chamadas.confirmou, 0, 'não pergunta à toa');
    assert.strictEqual(chamadas.enviado, 'ls -la');
    ok('colagem de uma linha vai direto, sem diálogo');
  }

  {
    const { chamadas, args } = io({ readClipboard: () => 'rm -rf /tmp/x\n' });
    const r = await pasteFlow(args);
    assert.strictEqual(r.sent, true);
    assert.strictEqual(r.reason, 'confirmed');
    assert.strictEqual(chamadas.confirmou, 1);
    assert.strictEqual(chamadas.enviado, 'rm -rf /tmp/x\n', 'envia o texto original, não o preview');
    ok('colagem arriscada confirmada envia o texto como está');
  }

  {
    const { chamadas, args } = io({
      readClipboard: () => 'rm -rf /\n',
      confirm: () => { chamadas.confirmou++; return false; },
    });
    const r = await pasteFlow(args);
    assert.strictEqual(r.sent, false);
    assert.strictEqual(r.reason, 'cancelled');
    assert.strictEqual(chamadas.enviado, null, 'cancelar não envia nada');
    ok('cancelar descarta a colagem inteira');
  }

  {
    const { chamadas, args } = io({ readClipboard: () => 'a\nb\nc\n', warn: false });
    const r = await pasteFlow(args);
    assert.strictEqual(r.sent, true);
    assert.strictEqual(r.reason, 'warning-disabled');
    assert.strictEqual(chamadas.confirmou, 0, 'com o aviso desligado, não pergunta');
    ok('preferência desligada cola sem perguntar');
  }

  {
    const { chamadas, args } = io({ readClipboard: () => '' });
    const r = await pasteFlow(args);
    assert.strictEqual(r.sent, false);
    assert.strictEqual(r.reason, 'empty');
    assert.strictEqual(chamadas.confirmou, 0);
    ok('área de transferência vazia não abre diálogo nem envia');
  }

  {
    const { chamadas, args } = io({ readClipboard: () => 'x'.repeat(MAX_PASTE_CHARS + 1) });
    const r = await pasteFlow(args);
    assert.strictEqual(r.sent, false);
    assert.strictEqual(r.reason, 'too-large');
    assert.strictEqual(chamadas.enviado, null);
    ok('colagem grande demais nunca chega ao PTY');
  }

  {
    // A leitura pode ser assíncrona; o fluxo não pode enviar antes de ter o texto.
    const { chamadas, args } = io({
      readClipboard: async () => { await new Promise((r) => setTimeout(r, 10)); return 'echo ok'; },
    });
    const r = await pasteFlow(args);
    assert.strictEqual(r.sent, true);
    assert.strictEqual(chamadas.enviado, 'echo ok');
    ok('leitura assíncrona da área de transferência é respeitada');
  }

  console.log(`\n${passed} verificações passaram.`);
  process.exit(0);
})().catch((err) => {
  console.error('\nFALHOU:', err);
  process.exit(1);
});
