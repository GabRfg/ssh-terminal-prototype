// Teste de segurança da janela, rodando DENTRO do Electron com o main.js real.
//
//   npm run test:electron
//
// Abre o app de verdade (janela oculta), e então age como uma página hostil
// faria: tenta levar a janela para outro documento, abrir janelas novas e
// pedir permissões do navegador. Cada tentativa precisa falhar.
//
// Por que importa: o preload expõe window.terminalAPI a QUALQUER documento
// carregado nesta janela. Se outra página chegar a ela — um .html arrastado
// para a janela já basta —, essa página digita na sessão SSH ativa.
const { app, BrowserWindow } = require('electron');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { sameDocument } = require(path.join(__dirname, '..', 'src', 'main', 'security'));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-'));
app.setPath('userData', path.join(tmp, 'userData'));

// Página "hostil": anuncia no título se recebeu a ponte do preload.
const evilPath = path.join(tmp, 'evil.html');
fs.writeFileSync(
  evilPath,
  '<!doctype html><title>x</title><script>' +
    "document.title = 'evil:' + typeof window.terminalAPI;" +
    '</script>'
);
const EVIL_URL = pathToFileURL(evilPath).href;
const APP_URL = pathToFileURL(path.join(__dirname, '..', 'src', 'renderer', 'index.html')).href;

let passed = 0;
function ok(name) {
  passed++;
  console.log(`  ok  ${name}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function finish(code) {
  // Espera o console esvaziar antes de sair.
  setTimeout(() => app.exit(code), 50);
}

// Janela oculta: o teste não precisa ser visto. Precisa ser registrado antes
// do main.js, que cria a janela assim que o app fica pronto.
app.on('browser-window-created', (_event, win) => {
  win.hide();
  win.on('show', () => win.hide());
});

// Carrega o processo principal real, com tudo o que ele configura.
require(path.join(__dirname, '..', 'src', 'main', 'main.js'));

app.whenReady().then(async () => {
  try {
    await sleep(300);
    const [win] = BrowserWindow.getAllWindows();
    assert.ok(win, 'o main.js criou a janela');
    const wc = win.webContents;
    if (wc.isLoading()) {
      await new Promise((r) => wc.once('did-finish-load', r));
    }
    assert.ok(sameDocument(wc.getURL(), APP_URL), `carregou ${wc.getURL()}`);
    assert.strictEqual(await wc.executeJavaScript('typeof window.terminalAPI'), 'object');
    ok('app carregado com a ponte disponivel');

    const run = (code) => wc.executeJavaScript(code, true).catch((e) => `erro: ${e.message}`);

    // 1. Navegação da janela principal — o mesmo efeito de arrastar um .html.
    let navigated = false;
    wc.on('did-navigate', () => { navigated = true; });
    await run(`location.href = ${JSON.stringify(EVIL_URL)}; 'ok'`);
    await sleep(1000);
    assert.strictEqual(navigated, false, 'a janela nao pode navegar');
    assert.ok(sameDocument(wc.getURL(), APP_URL), 'continua no index.html do app');
    assert.ok(!(await wc.executeJavaScript('document.title')).startsWith('evil:'), 'a pagina hostil nao rodou');
    ok('navegacao para outro documento e bloqueada');

    // Redirecionamento por meta refresh / form: mesmo resultado.
    await run(`location.replace(${JSON.stringify(EVIL_URL)}); 'ok'`);
    await sleep(800);
    assert.ok(sameDocument(wc.getURL(), APP_URL));
    ok('location.replace tambem e bloqueado');

    // 2. Janelas novas — inclusive o caminho do handler de links do xterm.
    const before = BrowserWindow.getAllWindows().length;
    const opened = await run(`String(window.open(${JSON.stringify(EVIL_URL)}))`);
    await sleep(800);
    assert.strictEqual(opened, 'null', 'window.open devolve null');
    assert.strictEqual(BrowserWindow.getAllWindows().length, before, 'nenhuma janela nova');
    ok('window.open e negado');

    // 3. Permissões do navegador: nenhuma é concedida.
    const notif = await run('Notification.requestPermission()');
    assert.strictEqual(notif, 'denied');
    // Leitura da área de transferência: uma página hostil leria senhas copiadas.
    const clip = await run(
      'navigator.clipboard.readText().then(() => "concedido", (e) => e.name)'
    );
    assert.strictEqual(clip, 'NotAllowedError');
    ok(`permissoes negadas (notificacao: ${notif}, clipboard: ${clip})`);

    // 4. A ponte continua funcionando para o próprio app.
    const res = await run('window.terminalAPI.listTunnels().then((l) => Array.isArray(l))');
    assert.strictEqual(res, true);
    ok('IPC do proprio app continua aceito');

    console.log(`\n${passed} grupos de teste passaram.`);
    finish(0);
  } catch (err) {
    console.error('\nFALHOU:', err.message);
    finish(1);
  }
});
