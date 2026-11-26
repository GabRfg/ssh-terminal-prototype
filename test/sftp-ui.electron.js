// Aba Arquivos (painel duplo), de ponta a ponta DENTRO do Electron:
// main.js real, preload real, sftp-panel.js real e o servidor SFTP de teste.
//
//   npm run test:electron
//
// Os diálogos nativos são trocados por respostas programadas (não há ninguém
// para clicar). Todo o resto — IPC, pastas autorizadas, fila, servidor — é o
// código de produção. O teste age como o usuário: clica, digita, arrasta.
//
// SHOTS=pasta salva capturas de tela de cada etapa nessa pasta.
const { app, BrowserWindow, dialog, shell } = require('electron');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createSftpServer, USER, PASS } = require('./helpers/sftp-test-server');
const { makeTmp } = require('./helpers/tmp');

const SHOTS = process.env.SHOTS ? path.resolve(process.env.SHOTS) : null;

app.setPath('userData', makeTmp('ui-userdata-'));

// --- pastas de trabalho -------------------------------------------------------
const work = makeTmp('ui-local-');
fs.mkdirSync(path.join(work, 'src'));
fs.writeFileSync(path.join(work, 'README.md'), '# leia-me\n');
fs.writeFileSync(path.join(work, 'src', 'app.js'), 'console.log(1);\n');
fs.writeFileSync(path.join(work, 'notas.txt'), 'notas locais');
fs.mkdirSync(path.join(work, '.ssh'));
fs.writeFileSync(path.join(work, '.ssh', 'id_ed25519'), 'CHAVE PRIVADA');

const remoteRoot = makeTmp('ui-remote-');
fs.mkdirSync(path.join(remoteRoot, 'logs'));
fs.writeFileSync(path.join(remoteRoot, 'deploy.sh'), '#!/bin/sh\necho ok\n');
fs.writeFileSync(path.join(remoteRoot, 'logs', 'app.log'), 'linha\n'.repeat(400));

// Servidor "malicioso" na raiz: nomes que não podem virar arquivo no Windows.
const server = createSftpServer({
  root: remoteRoot,
  extraEntries: {
    '/': [
      { name: 'CON', type: 'file', size: 10 },
      { name: 'fatura‮fdp.exe', type: 'file', size: 10 },
      { name: '..\\..\\Startup\\x.bat', type: 'file', size: 10 },
    ],
  },
});

// --- diálogos nativos programados --------------------------------------------
const dialogs = [];
let nextOpenDir = work;
let deleteAnswer = 1; // 1 = "Apagar"
dialog.showOpenDialog = async (_win, opts) => {
  dialogs.push({ kind: 'open', title: opts.title });
  return { canceled: false, filePaths: [nextOpenDir] };
};
dialog.showMessageBox = async (_win, opts) => {
  dialogs.push({ kind: 'message', title: opts.title, detail: opts.detail });
  if (/^Apagar/.test(opts.title)) return { response: deleteAnswer, checkboxChecked: false };
  if (/já existe/.test(opts.title)) return { response: 1, checkboxChecked: false }; // manter os dois
  return { response: 1, checkboxChecked: false }; // confirmações de lote
};
const trashed = [];
shell.trashItem = async (p) => {
  trashed.push(p);
  fs.rmSync(p, { recursive: true, force: true });
};

// --- utilidades ------------------------------------------------------------------
let passed = 0;
function ok(name) {
  passed++;
  console.log(`  ok  ${name}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function finish(code) {
  server.close();
  setTimeout(() => app.exit(code), 50);
}

app.on('browser-window-created', (_event, win) => {
  if (!SHOTS) {
    win.hide();
    win.on('show', () => win.hide());
  } else {
    win.setSize(1280, 800);
  }
});

require(path.join(__dirname, '..', 'src', 'main', 'main.js'));

app.whenReady().then(async () => {
  let wc;
  const js = (code) => wc.executeJavaScript(code, true);

  /** Espera uma expressão do renderer ficar verdadeira. */
  async function until(expr, what, timeout = 8000) {
    const end = Date.now() + timeout;
    for (;;) {
      const v = await js(`(() => { try { return ${expr}; } catch (e) { return false; } })()`);
      if (v) return v;
      if (Date.now() > end) {
        const status = await js('document.querySelector("#paneLocal .pane-status").textContent + " | " + document.querySelector("#paneRemote .pane-status").textContent');
        throw new Error(`tempo esgotado esperando: ${what}\n  status: ${status}`);
      }
      await sleep(60);
    }
  }

  let shot = 0;
  async function capture(name) {
    if (!SHOTS) return;
    await sleep(350);
    fs.mkdirSync(SHOTS, { recursive: true });
    const img = await wc.capturePage();
    fs.writeFileSync(path.join(SHOTS, `${String(++shot).padStart(2, '0')}-${name}.png`), img.toPNG());
  }

  // Trechos de DOM usados nas ações, injetados uma vez.
  const helpers = `
    window.__t = {
      pane: (side) => document.getElementById(side === 'local' ? 'paneLocal' : 'paneRemote'),
      names: (side) => [...__t.pane(side).querySelectorAll('.pane-rows .pane-row .pane-name')].map((n) => n.textContent),
      row: (side, name) => [...__t.pane(side).querySelectorAll('.pane-rows .pane-row')].find((r) => r.querySelector('.pane-name').textContent === name),
      mouse: (node, type, opts = {}) => node.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...opts })),
      click: (side, name, opts) => __t.mouse(__t.row(side, name), 'mousedown', opts),
      dbl: (side, name) => { __t.click(side, name); __t.mouse(__t.row(side, name), 'dblclick'); },
      key: (side, key, opts = {}) => __t.pane(side).querySelector('.pane-rows').dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...opts })),
      btn: (side, title) => [...__t.pane(side).querySelectorAll('.pane-toolbar .pane-btn')].find((b) => b.title.startsWith(title)),
      status: (side) => __t.pane(side).querySelector('.pane-status').textContent,
      overlay: (side) => { const o = __t.pane(side).querySelector('.pane-overlay'); return o.classList.contains('hidden') ? '' : o.textContent; },
      queueRows: (dir) => [...document.querySelectorAll('#view' + dir + ' .queue-body .queue-row')].map((r) => ({ name: r.querySelector('.qname').textContent, status: r.className })),
    }; true`;

  try {
    await sleep(300);
    const [win] = BrowserWindow.getAllWindows();
    wc = win.webContents;
    if (wc.isLoading()) await new Promise((r) => wc.once('did-finish-load', r));
    await js(helpers);

    // 1. Sem pasta autorizada: o painel local pede uma; o remoto pede conexão.
    await js('document.getElementById("tabFiles").click(); true');
    await until('__t.overlay("local").includes("Escolha uma pasta")', 'convite para autorizar pasta');
    assert.match(await js('__t.overlay("remote")'), /Conecte-se/);
    assert.strictEqual(await js('__t.btn("remote", "Pasta acima").disabled'), true);
    await capture('sem-pasta');
    ok('estado inicial: local pede pasta autorizada, remoto pede conexao');

    // 2. "Abrir pasta..." (diálogo nativo) autoriza e abre a pasta.
    await js('__t.pane("local").querySelector(".pane-overlay .btn").click(); true');
    await until('__t.names("local").includes("README.md")', 'listagem local');
    const localNames = await js('__t.names("local")');
    assert.deepStrictEqual(localNames.slice(0, 2).sort(), ['.ssh', 'src'], 'pastas primeiro');
    assert.ok(await js('__t.row("local", ".ssh").classList.contains("blocked")'), '.ssh marcada');
    assert.strictEqual(await js('__t.row("local", "README.md").children[1].textContent'), '10');
    assert.strictEqual(await js('__t.row("local", "src").children[2].textContent'), 'Pasta de arquivos');
    assert.strictEqual(dialogs.at(-1).kind, 'open');
    ok('Abrir pasta: dialogo nativo autoriza, lista com pastas primeiro e .ssh bloqueada');

    // 3. A ponte não alcança nada fora da pasta autorizada, mesmo chamada direto.
    const outside = await js('Promise.all([window.terminalAPI.localList("/etc"), window.terminalAPI.localList(' + JSON.stringify(path.join(work, '..')) + '), window.terminalAPI.localList(' + JSON.stringify(path.join(work, '.ssh')) + ')])');
    for (const r of outside) assert.strictEqual(r.ok, false, JSON.stringify(r));
    assert.match(outside[0].error, /fora das pastas autorizadas/);
    assert.match(outside[2].error, /bloqueado/i);
    const up = await js('window.terminalAPI.queueUpload([' + JSON.stringify(path.join(work, '.ssh', 'id_ed25519')) + '], "/")');
    assert.strictEqual(up.ok, false);
    ok('renderer chamando a ponte direto: /etc, pasta acima e .ssh recusados');

    // 4. Entrar em pasta, voltar, avançar e subir.
    await js('__t.dbl("local", "src"); true');
    await until('__t.names("local").join() === "app.js"', 'entrar em src');
    await js('__t.btn("local", "Voltar").click(); true');
    await until('__t.names("local").includes("README.md")', 'voltar');
    await js('__t.btn("local", "Avançar").click(); true');
    await until('__t.names("local").join() === "app.js"', 'avancar');
    await js('__t.key("local", "Backspace"); true');
    await until('__t.names("local").includes("README.md")', 'subir');
    assert.strictEqual(await js('__t.btn("local", "Pasta acima").disabled'), true, 'nao sobe acima da pasta autorizada');
    ok('navegacao: duplo clique, voltar, avancar, Backspace e limite da pasta autorizada');

    // 5. Filtro com curinga e ordenação por coluna.
    await js('{ const f = __t.pane("local").querySelector(".pane-filter"); f.value = "*.md"; f.dispatchEvent(new Event("input")); } true');
    assert.deepStrictEqual(await js('__t.names("local")'), ['README.md']);
    assert.match(await js('__t.status("local")'), /1 item \(de 4\)/);
    await js('{ const f = __t.pane("local").querySelector(".pane-filter"); f.value = ""; f.dispatchEvent(new Event("input")); } true');
    await js('__t.pane("local").querySelector(".col-size.pane-col").click(); __t.pane("local").querySelector(".col-size.pane-col").click(); true');
    const bySize = await js('__t.names("local").filter((n) => !["src", ".ssh"].includes(n))');
    assert.deepStrictEqual(bySize, ['notas.txt', 'README.md'], 'tamanho decrescente');
    ok('filtro *.md e ordenacao por tamanho');

    // 6. Conectar pelo formulário e aceitar a chave do host.
    const port = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
    await js(`
      document.getElementById('host').value = '127.0.0.1';
      document.getElementById('port').value = '${port}';
      document.getElementById('username').value = '${USER}';
      document.getElementById('password').value = '${PASS}';
      document.getElementById('btnConnect').click(); true`);
    await until('!document.getElementById("hostKeyModal").classList.contains("hidden")', 'prompt da chave do host');
    await js('document.getElementById("btnAcceptHostKey").click(); true');
    await js('document.getElementById("tabFiles").click(); true');
    await until('__t.names("remote").includes("deploy.sh")', 'listagem remota');
    assert.strictEqual(await js('__t.overlay("remote")'), '');
    assert.strictEqual(await js('__t.row("remote", "deploy.sh").children[2].textContent'), 'Script do Shell');
    assert.match(await js('__t.row("remote", "logs").children[4].textContent'), /^d[rwx-]{9}$/);
    ok('conectado: painel remoto lista com tipo e permissoes');

    // 7. Nomes hostis do servidor: visíveis, marcados, e não baixam.
    assert.ok(await js('__t.names("remote").includes("fatura⟨U+202E⟩fdp.exe")'), 'U+202E visivel');
    assert.ok(await js('__t.row("remote", "CON").classList.contains("blocked")'));
    await js('__t.click("remote", "CON"); __t.click("remote", "fatura⟨U+202E⟩fdp.exe", { ctrlKey: true }); __t.click("remote", "..\\\\..\\\\Startup\\\\x.bat", { ctrlKey: true }); true');
    assert.match(await js('__t.status("remote")'), /3 selecionado/);
    await js('__t.key("remote", "Enter", { ctrlKey: true }); true');
    await until('__t.status("remote").includes("Nada a transferir")', 'recusa de nomes hostis');
    const after = fs.readdirSync(work).sort();
    assert.deepStrictEqual(after, ['.ssh', 'README.md', 'notas.txt', 'src']);
    assert.ok(!fs.existsSync(path.join(work, '..', '..', 'Startup')));
    // Mesmo pedindo pela ponte, a fila recusa.
    const forced = await js('window.terminalAPI.queueDownload(["/CON"], ' + JSON.stringify(work) + ')');
    await sleep(400);
    assert.ok(!fs.existsSync(path.join(work, 'CON')), JSON.stringify(forced));
    await capture('nomes-hostis');
    ok('nomes hostis do servidor: marcados, nao baixam nem pela ponte');

    // 8. Upload: seleciona e usa o botão "Enviar".
    await js('__t.click("local", "README.md"); __t.click("local", "notas.txt", { ctrlKey: true }); true');
    assert.strictEqual(await js('__t.btn("local", "Enviar").disabled'), false);
    await js('__t.btn("local", "Enviar").click(); true');
    await until('__t.names("remote").includes("README.md") && __t.names("remote").includes("notas.txt")', 'upload aparece no remoto');
    assert.strictEqual(fs.readFileSync(path.join(remoteRoot, 'README.md'), 'utf8'), '# leia-me\n');
    ok('upload de 2 arquivos pelo botao Enviar; painel remoto se atualiza');

    // 9. Download por duplo clique e de pasta inteira por arrastar.
    await js('__t.dbl("remote", "deploy.sh"); true');
    await until('__t.names("local").includes("deploy.sh")', 'download por duplo clique');
    assert.strictEqual(fs.readFileSync(path.join(work, 'deploy.sh'), 'utf8'), '#!/bin/sh\necho ok\n');

    await js(`(() => {
      __t.click('remote', 'logs');
      const dt = new DataTransfer();
      const src = __t.row('remote', 'logs');
      src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
      const target = __t.row('local', 'src');
      target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
      const marked = target.classList.contains('drop-into');
      target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
      src.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
      return marked;
    })()`).then((marked) => assert.ok(marked, 'pasta destacada ao arrastar'));
    const logFile = path.join(work, 'src', 'logs', 'app.log');
    const end = Date.now() + 8000;
    while (!(fs.existsSync(logFile) && fs.statSync(logFile).size === 2400) && Date.now() < end) await sleep(60);
    assert.strictEqual(fs.statSync(logFile).size, 2400, 'pasta baixada para dentro de src/');
    ok('download por duplo clique e pasta inteira arrastada para dentro de uma pasta local');

    // 10. Filas e log.
    await js('document.getElementById("xferTabDownload").click(); true');
    await until('__t.queueRows("Download").length >= 2', 'fila de download');
    const dl = await js('__t.queueRows("Download")');
    assert.ok(dl.filter((r) => r.name !== 'CON').every((r) => /status-done/.test(r.status)), JSON.stringify(dl));
    assert.match(dl.find((r) => r.name === 'CON').status, /status-skipped/, 'o CON forcado aparece como pulado');
    assert.ok(dl.some((r) => r.name.includes('app.log')));
    await capture('fila-download');
    await js('document.getElementById("xferTabUpload").click(); true');
    assert.strictEqual(await js('__t.queueRows("Upload").length'), 2);
    await js('document.querySelector("#viewUpload .queue-toolbar .btn:last-child").click(); true');
    await until('__t.queueRows("Upload").length === 0', 'limpar concluidos');
    await js('document.getElementById("xferTabLog").click(); true');
    const log = await js('[...document.querySelectorAll("#logList .log-row")].map((r) => r.className + " " + r.textContent).join("\\n")');
    assert.match(log, /Pasta local autorizada/);
    assert.match(log, /warn.*Não transferido: CON/);
    await capture('log');
    await js('document.getElementById("xferTabBrowse").click(); true');
    ok('filas: downloads concluidos, limpar concluidos e log com os avisos');

    // 11. Nova pasta (F7) com validação no próprio diálogo, renomear (F2).
    await js('__t.pane("local").querySelector(".pane-rows").focus(); __t.key("local", "F7"); true');
    await until('!document.getElementById("nameModal").classList.contains("hidden")', 'dialogo de nome');
    await js('document.getElementById("nameInput").value = "CON"; document.getElementById("nameForm").requestSubmit(); true');
    await until('document.getElementById("nameHint").classList.contains("error")', 'erro no dialogo');
    assert.match(await js('document.getElementById("nameHint").textContent'), /reservado/);
    assert.ok(await js('!document.getElementById("nameModal").classList.contains("hidden")'), 'dialogo continua aberto');
    await js('document.getElementById("nameInput").value = "entregas"; document.getElementById("nameForm").requestSubmit(); true');
    await until('__t.names("local").includes("entregas")', 'pasta criada');
    assert.ok(fs.statSync(path.join(work, 'entregas')).isDirectory());

    await js('__t.click("local", "notas.txt"); __t.key("local", "F2"); true');
    await until('!document.getElementById("nameModal").classList.contains("hidden")', 'dialogo renomear');
    assert.strictEqual(await js('document.getElementById("nameInput").value'), 'notas.txt');
    await js('document.getElementById("nameInput").value = "notas-2026.txt"; document.getElementById("nameForm").requestSubmit(); true');
    await until('__t.names("local").includes("notas-2026.txt")', 'renomeado');
    ok('F7 recusa CON no proprio dialogo e cria "entregas"; F2 renomeia');

    // 12. Menu de contexto e exclusão (confirmação nativa; local vai para a Lixeira).
    await js(`(() => { __t.click('local', 'notas-2026.txt'); const r = __t.row('local', 'notas-2026.txt'); r.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 300 })); return true; })()`);
    const menu = await js('[...document.querySelectorAll("#ctxMenu .ctx-label")].map((n) => n.textContent)');
    assert.ok(menu.includes('Enviar para o servidor') && menu.includes('Mover para a Lixeira') && menu.includes('Renomear'), menu.join('|'));
    await capture('menu-contexto');
    await js('[...document.querySelectorAll("#ctxMenu .ctx-item")].find((b) => b.textContent.includes("Lixeira")).click(); true');
    await until('!__t.names("local").includes("notas-2026.txt")', 'exclusao local');
    assert.strictEqual(trashed.length, 1);
    assert.match(dialogs.at(-1).title, /Apagar nesta máquina/);

    deleteAnswer = 0; // usuário cancela no diálogo nativo
    await js('__t.click("remote", "notas.txt"); __t.key("remote", "Delete"); true');
    await sleep(500);
    assert.ok(fs.existsSync(path.join(remoteRoot, 'notas.txt')), 'cancelado: nada apagado');
    deleteAnswer = 1;
    await js('__t.key("remote", "Delete"); true');
    await until('!__t.names("remote").includes("notas.txt")', 'exclusao remota');
    assert.ok(!fs.existsSync(path.join(remoteRoot, 'notas.txt')));
    // Apagar a própria pasta autorizada não é possível nem pela ponte.
    const rootDel = await js('window.terminalAPI.localDelete([' + JSON.stringify(work) + '])');
    assert.strictEqual(rootDel.ok, false);
    ok('menu de contexto; exclusao local vai para a Lixeira; remota respeita o Cancelar');

    await capture('painel-duplo');

    // 13. Desconectar: painel remoto volta ao convite; o local continua.
    await js('document.getElementById("btnDisconnect").click(); true');
    await until('__t.overlay("remote").includes("Conecte-se")', 'remoto desconectado');
    assert.strictEqual(await js('__t.names("remote").length'), 0);
    assert.ok(await js('__t.names("local").includes("README.md")'));
    assert.strictEqual(await js('__t.btn("local", "Enviar").disabled'), true, 'sem destino, sem envio');
    ok('desconectar limpa o painel remoto e mantem o local');

    console.log(`\n${passed} grupos de teste passaram.`);
    finish(0);
  } catch (err) {
    console.error('\nFALHOU:', err.stack || err.message);
    try { console.error(await js('JSON.stringify({up: __t.queueRows("Upload"), log: [...document.querySelectorAll("#logList .log-row")].map((r) => r.textContent)})')); } catch {}
    console.error('remoto:', fs.readdirSync(remoteRoot));
    if (SHOTS) await capture('falha').catch(() => {});
    finish(1);
  }
});
