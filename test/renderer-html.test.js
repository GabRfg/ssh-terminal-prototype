// Invariantes de segurança do index.html.
//
// Por que existe: o CSP do app mora numa <meta> dentro do próprio HTML, e o
// HTML é o arquivo que mais muda quando se mexe em layout. Uma diretiva
// removida sem querer não quebra nada visível — o app continua abrindo, e a
// proteção simplesmente deixa de existir. Este teste falha nesse caso.
//
// Roda em Node puro: lê o arquivo como texto, sem DOM e sem Electron.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const HTML_PATH = path.join(__dirname, '..', 'src', 'renderer', 'index.html');
const html = fs.readFileSync(HTML_PATH, 'utf-8');

let passed = 0;
function ok(name) {
  passed++;
  console.log(`  ok  ${name}`);
}

// --- O CSP continua restritivo ---------------------------------------------
{
  const meta = html.match(/<meta http-equiv="Content-Security-Policy"[\s\S]*?>/);
  assert.ok(meta, 'o index.html precisa declarar um Content-Security-Policy');

  const csp = meta[0].replace(/\s+/g, ' ');
  for (const diretiva of [
    "default-src 'none'",   // nega tudo por padrão; cada outra libera o mínimo
    "script-src 'self'",    // nada de CDN e nada de script inline
    "font-src 'self'",
  ]) {
    assert.ok(csp.includes(diretiva), `o CSP perdeu "${diretiva}"`);
  }

  // A ausência de connect-src é intencional e é consequência da arquitetura:
  // o socket SSH vive no processo principal, então o Renderer não faz
  // requisição de rede alguma. Se alguém adicionar um, é sinal de que passou
  // a fazer — e isso merece decisão explícita, não um teste passando calado.
  assert.ok(!csp.includes('connect-src'), 'apareceu connect-src: o Renderer passou a falar com a rede?');

  // 'unsafe-inline' é tolerado só em style-src, porque o xterm.js cria
  // elementos <style> em tempo de execução. Em script-src seria execução de
  // código arbitrário.
  const scriptSrc = csp.match(/script-src[^;]*/);
  assert.ok(scriptSrc && !scriptSrc[0].includes('unsafe'), 'script-src não pode ter unsafe-inline nem unsafe-eval');
  ok('o CSP mantém default-src none, script-src self e nenhum connect-src');
}

// --- Nenhum script inline ---------------------------------------------------
{
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
  assert.ok(scripts.length > 0, 'o index.html carrega scripts');

  for (const [, attrs, corpo] of scripts) {
    assert.ok(/\bsrc=/.test(attrs), `script sem src (inline) encontrado: ${attrs.trim().slice(0, 60)}`);
    assert.strictEqual(corpo.trim(), '', 'um <script src> não pode ter corpo');
  }
  ok(`os ${scripts.length} scripts são externos, nenhum inline`);
}

// --- Nenhum handler inline no markup ---------------------------------------
{
  // onclick=, onload=, onerror=... todos são execução de código no HTML, que
  // o script-src 'self' já bloquearia — mas falhar aqui é mais claro do que
  // descobrir pelo console que um botão não faz nada.
  const handlers = [...html.matchAll(/\son[a-z]+\s*=\s*["']/gi)].map((m) => m[0].trim());
  assert.deepStrictEqual(handlers, [], `handlers inline no HTML: ${handlers.join(', ')}`);
  ok('nenhum handler inline (onclick e afins) no markup');
}

// --- Nada vem da rede -------------------------------------------------------
{
  // Todo asset é servido do node_modules local ou da própria pasta. Baixar
  // código executável pela rede sem verificação de integridade é a mesma
  // classe de problema que a verificação de host resolve.
  const urls = [...html.matchAll(/(?:src|href)\s*=\s*["']([^"']+)["']/g)].map((m) => m[1]);
  const externas = urls.filter((u) => /^(https?:)?\/\//i.test(u));
  assert.deepStrictEqual(externas, [], `assets externos no index.html: ${externas.join(', ')}`);

  for (const u of urls) {
    assert.ok(
      u.startsWith('../../node_modules/') || !u.includes('/') || u.startsWith('./'),
      `asset em caminho inesperado: ${u}`
    );
  }
  ok(`os ${urls.length} assets vêm do node_modules local ou da própria pasta`);
}

// --- Os elementos que o renderer procura existem ----------------------------
{
  // O renderer busca cada um por getElementById e não confere o resultado.
  // Um id perdido numa reestruturação de layout vira TypeError na hora de
  // conectar, não na hora de abrir — ou seja, longe da causa.
  const obrigatorios = [
    'terminalContainer', 'host', 'port', 'username', 'password',
    'btnConnect', 'btnDisconnect', 'btnSaveProfile', 'btnDeleteProfile',
    'statusIndicator', 'statusText', 'statusDims', 'statusUptime',
    'tabTerminal', 'tabTunnels', 'tabFiles', 'tabOptions',
    'panelTerminal', 'panelTunnels', 'panelFiles', 'panelOptions',
    'termSearch', 'termSearchInput', 'termSearchCount',
    'termSearchPrev', 'termSearchNext', 'termSearchCase',
    'termSearchRegex', 'termSearchClose',
    'hostKeyModal', 'hostChangedModal', 'nameModal',
    'warnOnPaste',
    'profileList', 'profileEmpty', 'btnNewConnection', 'connectTitle',
    'panelConnect', 'tabIdentities', 'panelIdentities', 'identityCount',
    'hostsList', 'hostsEmpty',
  ];
  const faltando = obrigatorios.filter((id) => !new RegExp(`id="${id}"`).test(html));
  assert.deepStrictEqual(faltando, [], `ids que o renderer usa e sumiram do HTML: ${faltando.join(', ')}`);
  ok(`os ${obrigatorios.length} ids que o renderer procura estão no HTML`);
}

// --- Todo elemento marcado como escondido tem regra que o esconda ----------
{
  // Este CSS não tem uma `.hidden` genérica: cada uma é escopada à classe do
  // elemento (`.panel.hidden`, `.tab-badge.hidden`...). Marcar um elemento
  // novo com `class="x hidden"` e esquecer a regra deixa ele permanentemente
  // visível, sem erro nenhum no console — foi o que aconteceu com a barra de
  // busca, que nasceu visível e só apareceu quando alguém olhou a tela.
  const css = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'style.css'), 'utf-8'
  );
  const generica = /(^|\})\s*\.hidden\s*\{/.test(css);

  const semRegra = [];
  for (const [, attr] of html.matchAll(/class="([^"]*\bhidden\b[^"]*)"/g)) {
    if (generica) break;
    const classes = attr.split(/\s+/).filter((c) => c && c !== 'hidden');
    const escondido = classes.some((c) =>
      new RegExp(`\\.${c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.hidden\\b`).test(css)
    );
    if (!escondido) semRegra.push(attr);
  }
  assert.deepStrictEqual(semRegra, [],
    `elementos marcados como escondidos sem regra que os esconda: ${semRegra.join(' | ')}`);
  ok('todo elemento com a classe hidden tem regra de CSS que o esconde');
}

// --- Sem texto de interface em inglês solto ---------------------------------
{
  // A interface é em pt-BR. "Options" ficou meses no meio de abas em
  // português; este caso impede a reincidência silenciosa.
  assert.ok(!/>\s*Options\s*</.test(html), 'a aba voltou a se chamar "Options"');
  assert.ok(/lang="pt-BR"/.test(html), 'o <html> declara lang="pt-BR"');
  ok('a interface declara pt-BR e não tem a aba "Options" de volta');
}

console.log(`\n${passed} verificações passaram.`);
