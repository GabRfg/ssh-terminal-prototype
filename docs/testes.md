# Testes

*[Arquitetura](arquitetura.md) · [Segurança](seguranca.md) · [Recursos](recursos.md) · [Armadilhas](armadilhas.md) · [Testes](testes.md) · [← README](../README.md)*

**173 verificações em 16 arquivos**, mais dois testes que abrem o app de verdade.

Testar um cliente SSH esbarra num problema prático: quase tudo que importa
acontece contra um servidor remoto, dentro do Electron, atrás de uma interface
gráfica. Nenhum dos três é fácil de automatizar. A saída foi dividir em três
níveis, do mais barato ao mais caro, e empurrar o máximo de lógica para o
primeiro.

---

## Nível 1 — Node puro, sem servidor e sem Electron

A maior parte das regras deste app é decisão, não entrada e saída: este caminho
local está contido na pasta autorizada? este nome de arquivo é aceitável no
Windows? qual aviso mostrar antes de fechar a janela? esta posição de janela
ainda cabe nos monitores ligados?

Essas decisões foram extraídas como funções puras, em módulos que **de propósito
não importam o Electron** — recebem o que precisam por parâmetro. Assim rodam em
`node test/x.test.js`, em milissegundos, sem mock nenhum.

| Arquivo | Cobre |
| --- | --- |
| `known-hosts.test.js` | Impressão digital no formato OpenSSH, os três desfechos, normalização do nome do host, conflito entre grafias, migração de arquivo antigo, JSON corrompido |
| `settings-store.test.js` | Validação de preferências por faixa, enumeração e hexadecimal; a família da fonte que termina dentro de CSS; completar as 21 cores do tema |
| `security.test.js` | Protocolos de link aceitos e recusados, URL com credencial embutida, validação do remetente de IPC |
| `profile-store.test.js` | Campos validados, e que um `password` enviado junto é descartado em vez de gravado |
| `quit-prompt.test.js` | Qual dos três avisos aparece, e a precedência de transferência em andamento |
| `paste-guard.test.js` | Classificação de colagens (quebra no fim, várias linhas, CR sozinho, escape, inversão de direção, limite de tamanho) e o fluxo de confirmação com tudo injetado |
| `window-state.test.js` | Posição salva com dois monitores revalidada contra um só |
| `sftp.test.js` | Validação de caminhos e nomes (13 nomes recusados, travessia de diretório incluída), tradução dos códigos de status, limite de transferências, e a garantia de que a validação acontece **antes** de o canal SFTP abrir |
| `local-files.test.js` | Pastas autorizadas, contenção conferida depois do `realpath`, locais protegidos, regras de nome do Windows |
| `port-forwarder.test.js` | Validação de regras, 8 MiB atravessando com sha256 conferido, 12 conexões simultâneas, dados enviados antes de o canal abrir, porta ocupada, falha de canal isolada, liberação da porta ao fechar |
| `renderer.profiles.test.js` | A interface de conexões salvas, num DOM mínimo montado a partir do `index.html` de verdade — inclusive que nenhuma senha chega a ela |
| `renderer.profiles.test.js` (teclas) | Os atalhos de copiar e colar sobre o handler de teclas real do xterm — inclusive que **Ctrl+C e Ctrl+V não são interceptados** |
| `renderer-html.test.js` | Invariantes do `index.html` lidos como texto: o CSP mantém `default-src 'none'`, `script-src 'self'` e nenhum `connect-src`; nada de script ou handler inline; nenhum asset da rede; os 43 ids que o renderer procura; e que todo elemento marcado como escondido tem regra de CSS que o esconda |
| `renderer.profiles.test.js` (rail) | A lista de conexões, "Nova conexão", a bolinha da sessão aberta, o cronômetro e o painel de identidades |
| `renderer.profiles.test.js` (addons) | Ativação do Unicode 11, a recriação do WebGL ao perder o contexto com teto de tentativas, e a barra de busca inteira — inclusive que **Ctrl+F não é interceptado** |

---

## Nível 2 — Servidor SSH de verdade, em memória

Validação testada isoladamente não prova que o protocolo funciona. Estes testes
sobem um `ssh2.Server` no mesmo processo e conectam com o `SshService` real —
handshake, verificação de host e autenticação incluídos. É servidor de verdade,
não dublê de chamadas.

| Arquivo | Cobre |
| --- | --- |
| `port-forwarder.ssh.test.js` | Tráfego por canais `direct-tcpip` reais, multiplexação, os dois códigos de recusa do protocolo, e os túneis caindo junto com a conexão |
| `sftp.ssh.test.js` | Um subsistema SFTP apoiado numa pasta temporária real, implementando os pedidos do protocolo sobre `fs`: listagem, links simbólicos, criar, renomear, apagar, 3 MiB em cada sentido com sha256 conferido, 4 transferências simultâneas, cancelamento sem deixar arquivo pela metade, recusa de permissão, servidor sem o subsistema, e queda da conexão no meio de uma transferência |
| `transfer-queue.ssh.test.js` | Pastas inteiras, os quatro desfechos de conflito, cancelamento de lote e log |

O servidor SFTP do `helpers/sftp-test-server.js` tem 321 linhas porque
implementa o protocolo sobre disco de verdade. Foi o que permitiu descobrir a
[armadilha da `WriteStream`](armadilhas.md): um dublê teria concordado com o
código errado.

---

## Nível 3 — O processo principal, com um Electron dublê

`main-wiring.test.js` substitui o módulo `electron` por um dublê, carrega o
`src/main/main.js` de verdade e executa o `setupIpcBridge()` e o
`createWindow()` inteiros.

Ele existe por um motivo concreto: um handler registrado **antes** da linha que
declarava o `sftpHandler` passou pelo `node --check`, passou pelos 124 testes
que havia, e quebrou o app no `npm start` com
`Cannot access 'sftpHandler' before initialization`. Nenhum teste carregava o
`main.js`, porque ele só roda dentro do Electron.

Verifica:

- que nada estoura em execução ao carregar o módulo e montar a ponte IPC;
- que a janela nasce com `contextIsolation`, `sandbox` e o handler de `close`;
- que o menu tem os itens esperados e **não** sequestra Ctrl+C nem Ctrl+V — num
  terminal, essas teclas pertencem ao processo remoto;
- que os **37 canais** que o preload chama têm handler do outro lado, e que os
  10 eventos que o processo principal emite têm assinante — isso pega nome de
  canal digitado diferente nos dois lados, que também só apareceria usando o app.

Roda primeiro na fila do `npm test`: se a fiação está quebrada, o resto não
interessa.

---

## Nível 4 — O app real, em janela oculta

Dois testes abrem o Electron de verdade, porque o que eles verificam não existe
fora dele:

- `security.electron.js` repete os ataques contra a janela: navegação,
  `location.replace`, `window.open`, arquivo arrastado, pedidos de permissão.
  Cada um precisa falhar.
- `sftp-ui.electron.js` faz o que um Renderer comprometido faria — chama a ponte
  direto com `/etc`, a pasta acima da autorizada, `.ssh` e `CON` — e confere que
  nada passa.

```bash
npm test               # níveis 1 a 3
npm run test:electron  # nível 4
```

---

## As defesas foram conferidas por mutação

Um teste que nunca falhou não prova nada. As proteções principais foram
verificadas desligando cada uma e confirmando que algum teste quebra:

| Desligar | Quebra |
| --- | --- |
| A checagem de nome na fila de transferência | `transfer-queue.ssh.test.js` |
| A contenção conferida depois do `realpath` | `local-files.test.js` |
| A checagem do destino antes de gravar | `sftp.ssh.test.js` |
| Trocar o `sftpHandler` içado de volta para `const` | `main-wiring.test.js` |
| A checagem de quebra de linha no `paste-guard` | `paste-guard.test.js` |
| O tratamento de `onContextLoss` do WebGL | `renderer.profiles.test.js` |
| A regra `.term-search.hidden` do CSS | `renderer-html.test.js` |
| Uma diretiva do CSP | `renderer-html.test.js` |

O último é o mais ilustrativo: com a mutação aplicada, o `node --check`
continuou passando — era erro de execução, não de sintaxe — e só o teste de
fiação acusou.

---

## O que não é testado

O restante da interface é verificado à mão. Não há teste de renderização do
terminal, de redimensionamento com programa de tela cheia aberto, nem das
paletas de cor. Para conferir um túnel contra um servidor real:

```bash
psql -h 127.0.0.1 -p 5433 -U <usuario> <banco>
netstat -an | findstr 5433      # Windows: 127.0.0.1:5433, nunca 0.0.0.0:5433
```
