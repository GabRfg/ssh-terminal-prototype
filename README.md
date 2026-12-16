# Protótipo de Terminal SSH em Electron (Node.js + ssh2 + xterm.js)

*[English version](README.en.md)*

Cliente SSH funcional escrito para entender como clientes de terminal gráficos
(PuTTY, Bitvise, Termius) funcionam internamente. Terminal interativo com PTY,
verificação de identidade do host, túneis locais, painel duplo de arquivos por
SFTP e conexões salvas.

> **Status:** protótipo de estudo, não software de produção.
> Veja [Limitações conhecidas](#limitações-conhecidas) antes de usar contra
> qualquer servidor que importe.

## Intuito

Passo boa parte do dia em sessões SSH contra servidores Linux e nunca havia
parado para pensar no que o cliente de terminal faz. Um cliente gráfico resolve
três problemas ao mesmo tempo:

1. **Falar o protocolo SSH** — handshake, verificação da identidade do servidor,
   autenticação, multiplexação de canais
2. **Alocar e operar um PTY** (pseudo-terminal) no host remoto, para que programas
   interativos (`vim`, `top`, `htop`) se comportem como em um TTY real
3. **Emular um terminal localmente** — interpretar sequências de escape ANSI,
   tratar redimensionamento e renderizar a grade de caracteres rápido o bastante
   para parecer instantâneo

Então reconstruí uma versão mínima para descobrir. Nada foi decompilado e nenhum
código de terceiros foi usado: o comportamento dos clientes existentes serviu de
especificação, e a implementação é própria, sobre bibliotecas abertas.

## O que faz

- **Terminal interativo** com PTY remoto (`xterm-256color`), renderização por
  GPU, busca no histórico (Ctrl+Shift+F), largura correta de CJK e emoji,
  redimensionamento propagado ao servidor e hyperlinks OSC 8 com confirmação.
- **Verificação da identidade do host** no modelo do OpenSSH: impressão digital
  SHA-256, confirmação na primeira conexão e **recusa** quando a chave muda.
- **Túneis locais** (`ssh -L`), multiplexados na sessão já aberta, escutando
  sempre em `127.0.0.1`.
- **Arquivos por SFTP** na mesma sessão: painel duplo local/remoto, filas de
  envio e download com pastas inteiras, conflitos, cancelamento e log.
- **Conexões salvas** com nome, host, porta e usuário — [a senha nunca é
  guardada](docs/recursos.md#a-senha-nunca-é-guardada), sob nenhuma configuração.
- **Copiar e colar** com Ctrl+Shift+C/V e menu de contexto, com
  [aviso antes de colar várias linhas](docs/recursos.md#copiar-e-colar) — Ctrl+C
  e Ctrl+V continuam indo para o servidor.
- **Preferências** de paleta, fonte e comportamento do terminal, aplicadas ao
  vivo e validadas no processo principal.

## Por dentro

Arquitetura padrão de cliente de terminal em Electron (como VS Code Terminal,
Hyper e Tabby): três processos, com uma regra que organiza tudo —
**o Renderer nunca toca em rede, disco ou credencial.**

```
Renderer  (xterm.js, interface)      desenha e manda mensagens
   ↕  contextBridge                  21 métodos, nada de Node
Main      (ssh2, fs, diálogos)       fala SSH, grava arquivo, decide o que é permitido
   ↕  socket
Servidor SSH
```

O socket SSH vive no processo principal, então o Renderer não faz requisição de
rede alguma — por isso o CSP dele não tem `connect-src`.

As notas de implementação estão em `docs/`:

| | |
| --- | --- |
| [Arquitetura](docs/arquitetura.md) | O caminho de uma tecla até o servidor, e o que cada módulo faz |
| [Segurança](docs/seguranca.md) | Identidade do host, isolamento do Renderer, CSP, links |
| [Recursos](docs/recursos.md) | Preferências, túneis, SFTP e conexões salvas — e o porquê de cada decisão |
| [Armadilhas](docs/armadilhas.md) | Três comportamentos de biblioteca que não estão na documentação e mudaram o código |
| [Testes](docs/testes.md) | 129 verificações em 14 arquivos, em quatro níveis |

Se for ler só uma, leia [Armadilhas](docs/armadilhas.md) — é a parte que eu não
teria aprendido lendo sobre SSH.

## Como executar

Requer Node.js 18 ou superior.

```bash
cd ssh-terminal-prototype
npm install
npm start
```

Preencha host, porta, usuário e senha e clique em **Conectar**. Na primeira
conexão a um servidor, confirme a impressão digital no diálogo — ela é
comparável com a saída de `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` no
servidor. Teste contra um container local ou uma VM sua.

```bash
npm test               # 173 verificações: host, preferências, segurança, túneis, SFTP, filas, fiação do IPC
npm run test:electron  # app real: restrições da janela e a aba Arquivos de ponta a ponta
```

<details>
<summary>Se o <code>npm start</code> falhar com "Electron failed to install correctly"</summary>

A partir do npm 11.20, scripts de instalação ficam bloqueados por padrão e
exigem aprovação por pacote. O pacote `electron` no npm é só um stub: o binário
de verdade é baixado por um `postinstall`. Com o script bloqueado, o
`npm install` **termina com sucesso** (`exit 0`, `info ok`) sem baixar nada, e a
falha só aparece no `npm start`.

```bash
npm install-scripts approve electron
rm -rf node_modules/electron        # Windows: Remove-Item -Recurse -Force node_modules\electron
npm install
```

A remoção da pasta é necessária: aprovar não reexecuta o script de um pacote já
instalado, porque o npm considera a árvore satisfeita e não refaz nada.

Os outros dois scripts bloqueados, de `ssh2` e `cpu-features`, podem continuar
bloqueados. Servem para compilar o `cpu-features`, que é opcional.

</details>

## O que aprendi

**Alocar o PTY não é opcional.** Sem `client.shell({ term: 'xterm-256color' })`
você ganha um stream, mas não controle de jobs, nem edição de linha, nem cores —
programas de tela cheia quebram por completo. O lado remoto precisa acreditar
que está falando com um terminal de verdade.

**Redimensionar precisa ser propagado.** Refazer o `fit()` do xterm.js
localmente é só metade: o `stream.setWindow(rows, cols)` tem que avisar o PTY
remoto também, ou o `vim` continua desenhando nas dimensões antigas.

**Os padrões do Electron *são* o modelo de segurança.** `contextIsolation: true`
e `nodeIntegration: false` significam que o Renderer não alcança `require`, o
sistema de arquivos ou a rede. Cada capacidade precisa ser entregue
deliberadamente pelo `contextBridge`. É restritivo de propósito, e é por isso
que um Renderer comprometido não lê as chaves SSH do usuário.

**Criptografia não é autenticação.** A verificação da chave do host era
justamente a parte que eu, como *usuário* de SSH, sempre tinha tomado como dada
— aquele aviso na primeira conexão é a razão inteira de uma sessão criptografada
ser também uma sessão com a máquina certa.

**O silêncio de uma biblioteca não é concordância.** Três comportamentos me
custaram tempo real e não estão documentados em lugar nenhum: o `hostVerifier`
do `ssh2` aceita qualquer host se o callback retornar um valor, a `WriteStream`
dele nunca emite `finish`, e o xterm.js substitui o objeto `theme` em vez de
mesclar. O primeiro desliga a verificação de host sem erro algum.

## Limitações conhecidas

Documentadas de propósito — abaixo está a distância entre este protótipo e um
cliente real:

- **Só autenticação por senha.** Chave privada, passphrase, agente SSH e
  `keyboard-interactive` não estão ligados, o que significa que um servidor que
  exige 2FA não é alcançável.
- **Credenciais permanecem em memória** no processo principal durante a conexão
  (o `ssh2` guarda a configuração). No Renderer, o campo de senha é limpo assim
  que a sessão abre.
- **Sem abas de terminal e sem persistência de sessão** além dos perfis: só uma
  sessão roda por vez, e túneis não são restaurados.
- **Transferências SFTP não retomam.** Uma transferência interrompida recomeça
  do zero; edição remota e sincronização de pasta não existem. Apagar pasta
  remota exige que ela esteja vazia, de propósito.
- **Arrastar do Explorer** para o painel remoto não é aceito: arquivos fora das
  pastas autorizadas entram por "Enviar de outra pasta...".
- **Só forwarding local.** Remoto (`ssh -R`) e dinâmico/SOCKS (`ssh -D`) não
  foram implementados.
- **Túneis aceitam qualquer programa desta máquina**, como o `ssh -L`. Isso
  inclui o navegador: ao encaminhar uma interface web (o painel do Proxmox, por
  exemplo), um site malicioso pode tentar alcançá-la via `127.0.0.1` (DNS rebinding). Feche o túnel quando não
  estiver usando.
- **`cpu-features` não compilado.** Dependência nativa opcional do `ssh2`, que
  funciona sem ela pelo caminho em JavaScript puro.
- **Cobertura parcial.** A lógica e os protocolos são testados; o restante da
  interface é verificado à mão. Detalhe em [Testes](docs/testes.md).

## Construído com

[Electron](https://www.electronjs.org/) ·
[ssh2](https://github.com/mscdex/ssh2) ·
[xterm.js](https://xtermjs.org/)

## Licença

MIT
