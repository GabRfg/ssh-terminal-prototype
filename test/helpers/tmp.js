// Pastas temporárias para testes que usam pastas autorizadas.
//
// Não usam os.tmpdir(): no Windows ele fica em C:\Users\<voce>\AppData\Local\Temp,
// e AppData é um local protegido pelo painel local (contém a pasta
// Inicializar). Ficam em <projeto>/.test-tmp, que o .gitignore ignora.
const fs = require('fs');
const path = require('path');

const BASE = path.join(__dirname, '..', '..', '.test-tmp');

function makeTmp(prefix) {
  fs.mkdirSync(BASE, { recursive: true });
  return fs.realpathSync(fs.mkdtempSync(path.join(BASE, prefix)));
}

function cleanTmp() {
  fs.rmSync(BASE, { recursive: true, force: true });
}

module.exports = { makeTmp, cleanTmp, BASE };
