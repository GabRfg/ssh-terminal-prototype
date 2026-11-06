// Funções puras de security.js, em Node, sem Electron:
// quem pode falar com o IPC e quais links podem sair para o navegador.
const assert = require('assert');
const path = require('path');

const {
  appUrlFor,
  sameDocument,
  isTrustedSender,
  parseExternalUrl,
} = require(path.join(__dirname, '..', 'src', 'main', 'security'));

let passed = 0;
function ok(name) {
  passed++;
  console.log(`  ok  ${name}`);
}

const APP_URL = appUrlFor(path.join(__dirname, '..', 'src', 'renderer', 'index.html'));

// --- mesmo documento --------------------------------------------------------
{
  assert.ok(sameDocument(APP_URL, APP_URL));
  assert.ok(sameDocument(`${APP_URL}#aba`, APP_URL), 'fragmento nao muda o documento');
  assert.ok(sameDocument(`${APP_URL}?x=1`, APP_URL), 'query nao muda o documento');
  assert.ok(!sameDocument(APP_URL.replace('index.html', 'outro.html'), APP_URL));
  assert.ok(!sameDocument('file:///tmp/evil.html', APP_URL));
  assert.ok(!sameDocument('https://example.com/index.html', APP_URL));
  assert.ok(!sameDocument('', APP_URL));
  assert.ok(!sameDocument(null, APP_URL));
  assert.ok(!sameDocument('nao e url', APP_URL));

  // Windows: caminho sem diferenciar maiúsculas; Linux/macOS: diferencia.
  const win = 'file:///C:/Users/a/app/src/renderer/index.html';
  assert.ok(sameDocument('file:///c:/users/A/APP/src/renderer/index.html', win, 'win32'));
  assert.ok(!sameDocument('file:///c:/users/A/APP/src/renderer/index.html', win, 'linux'));
  assert.ok(!sameDocument('file:///C:/Users/a/evil.html', win, 'win32'));
  ok('sameDocument compara so o documento, com regra de maiusculas por SO');
}

// --- remetente do IPC --------------------------------------------------------
{
  const frame = (url, parent = null) => ({ senderFrame: { url, parent } });

  assert.ok(isTrustedSender(frame(APP_URL), APP_URL), 'app no frame principal');
  assert.ok(!isTrustedSender(frame('file:///tmp/evil.html'), APP_URL), 'outro documento');
  assert.ok(!isTrustedSender(frame('https://evil.example'), APP_URL), 'pagina remota');
  assert.ok(!isTrustedSender(frame(APP_URL, { url: APP_URL }), APP_URL), 'subframe recusado');
  assert.ok(!isTrustedSender({ senderFrame: null }, APP_URL), 'frame destruido');
  assert.ok(!isTrustedSender({}, APP_URL));
  assert.ok(!isTrustedSender(undefined, APP_URL));
  ok('isTrustedSender aceita so o index.html do app no frame principal');
}

// --- links externos ----------------------------------------------------------
{
  assert.strictEqual(parseExternalUrl('https://github.com/x').href, 'https://github.com/x');
  assert.strictEqual(parseExternalUrl('http://intranet.local/').protocol, 'http:');

  const bad = [
    'file:///C:/Windows/System32/calc.exe',
    'javascript:alert(1)',
    'data:text/html,<script>x</script>',
    'smb://servidor/compartilhamento',
    'ms-msdt:/id PCWDiagnostic',               // protocolo registrado no Windows (Follina)
    'vscode://file/c:/x',
    'https://banco.com.br@site-malicioso.com/', // credencial disfarça o destino
    'https://user:senha@site.com/',
    'nao e url',
    '',
    null,
    42,
    `https://x.com/${'a'.repeat(2100)}`,
  ];
  for (const url of bad) {
    assert.strictEqual(parseExternalUrl(url), null, String(url).slice(0, 60));
  }
  ok(`parseExternalUrl aceita so http(s) e recusa ${bad.length} casos perigosos`);
}

console.log(`\n${passed} grupos de teste passaram.`);
