// Qual aviso aparece ao fechar a janela.
//
// O diálogo é do Electron e só roda dentro do app; o que dá para testar em
// Node puro — e o que erra na prática — é a escolha do texto.
const assert = require('assert');
const path = require('path');

const { describeQuit } = require(path.join(__dirname, '..', 'src', 'main', 'quit-prompt'));

let passed = 0;
function ok(name) {
  passed++;
  console.log(`  ok  ${name}`);
}

// --- ocioso ---------------------------------------------------------------
{
  const p = describeQuit({ activeTransfers: 0, isConnected: false });
  assert.strictEqual(p.kind, 'idle');
  assert.match(p.message, /Fechar o aplicativo\?/);
  assert.strictEqual(p.confirmLabel, 'Sair');

  // Chamada sem argumento nenhum não pode explodir: se o estado do app ainda
  // não existe, o caso trivial é o certo.
  assert.strictEqual(describeQuit().kind, 'idle');
  assert.strictEqual(describeQuit({}).kind, 'idle');
  ok('sem sessão e sem transferência, pergunta simples');
}

// --- conectado ------------------------------------------------------------
{
  const p = describeQuit({ activeTransfers: 0, isConnected: true, target: 'deploy@vps.exemplo.com:2222' });
  assert.strictEqual(p.kind, 'connected');
  assert.match(p.message, /sessão SSH com deploy@vps\.exemplo\.com:2222 ainda está aberta/);
  assert.match(p.detail, /túneis/);
  assert.strictEqual(p.confirmLabel, 'Encerrar e sair');

  // Sem destino conhecido, a frase continua correta em português.
  const sem = describeQuit({ isConnected: true });
  assert.strictEqual(sem.message, 'A sessão SSH ainda está aberta.');
  assert.strictEqual(describeQuit({ isConnected: true, target: '   ' }).message,
    'A sessão SSH ainda está aberta.', 'destino em branco não deixa espaço solto');
  ok('conectado avisa que a sessão e os túneis caem, com o destino quando há');
}

// --- transferência em andamento ------------------------------------------
{
  const uma = describeQuit({ activeTransfers: 1, isConnected: true });
  assert.strictEqual(uma.kind, 'transfers');
  assert.match(uma.message, /Há uma transferência em andamento/);
  assert.match(uma.detail, /aborta a transferência/);
  assert.strictEqual(uma.confirmLabel, 'Fechar e abortar');

  const varias = describeQuit({ activeTransfers: 4, isConnected: true });
  assert.match(varias.message, /Há 4 transferências em andamento/);
  assert.match(varias.detail, /todas elas/);
  ok('transferência em andamento diz quantas são e que serão abortadas');
}

// --- precedência ----------------------------------------------------------
//
// Transferência implica sessão aberta. Quem está transferindo precisa ver o
// aviso da transferência, não o da sessão — é o que se perde de fato.
{
  const p = describeQuit({ activeTransfers: 2, isConnected: true, target: 'a@b:22' });
  assert.strictEqual(p.kind, 'transfers');
  assert.ok(!p.message.includes('a@b:22'), 'o aviso de sessão não deve vencer');
  ok('transferência tem precedência sobre sessão aberta');
}

// --- entradas estranhas ---------------------------------------------------
//
// `activeTransfers` vem de um filter sobre a fila, mas o valor chega aqui
// sem contrato: o texto não pode sair quebrado por causa disso.
{
  for (const valor of [0, -1, NaN, Infinity, null, undefined, '3']) {
    const p = describeQuit({ activeTransfers: valor, isConnected: false });
    assert.strictEqual(p.kind, 'idle', `${String(valor)} deveria cair no caso ocioso`);
  }
  assert.strictEqual(describeQuit({ activeTransfers: 2.7 }).message,
    'Há 2 transferências em andamento.', 'fracionário é truncado, não impresso');
  ok('contagem inválida cai no caso ocioso em vez de imprimir lixo');
}

console.log(`\n${passed} grupos de teste passaram.`);
