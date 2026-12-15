# Protótipo de Terminal SSH em Electron (Node.js + ssh2 + xterm.js)

*[English version](README.en.md)*

Cliente SSH funcional escrito para entender como clientes de terminal gráficos
(PuTTY, Bitvise, Termius) funcionam internamente. O protótipo implementa a
arquitetura desacoplada padrão de clientes de terminal baseados em Electron
(como VS Code Terminal, Hyper e Tabby).

> **Status:** protótipo de estudo, não software de produção.
> Veja [Limitações conhecidas](#10-limitações-conhecidas) antes de usar contra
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

---

## 1. Arquitetura e Grafo de Comunicação IPC

```mermaid
sequenceDiagram
    autonumber
    actor Usuário
    participant Renderer as Renderer (index.html + xterm.js)
    participant Preload as Preload (contextBridge)
    participant Main as Main Process (main.js)
    participant Service as SshService (ssh2.Client)
    participant Store as KnownHostsStore
    participant Servidor as Servidor SSH Remoto

    Usuário->>Renderer: Digita credenciais e clica em Conectar
    Renderer->>Preload: window.terminalAPI.connect(config)
    Preload->>Main: ipcRenderer.send('ssh:connect', config)
    Main->>Service: sshService.connect(config)

    Service->>Servidor: Início do handshake SSH (troca de chaves)
    Servidor-->>Service: Chave pública do host
    Service->>Service: hostVerifier(chave)
    Service->>Store: Consulta identidade registrada

    alt Chave desconhecida
        Store-->>Service: Nenhum registro
        Service-->>Renderer: host-key-prompt (tipo + impressão digital)
        Usuário->>Renderer: Confere a impressão digital e decide
        Renderer->>Service: respondHostKey(aceito)
        Service->>Store: Registra identidade, se aceita
    else Chave registrada confere
        Store-->>Service: Impressão digital idêntica
    else Chave registrada MUDOU
        Store-->>Service: Impressão digital diferente
        Service-->>Renderer: host-key-changed + erro
        Note over Service,Servidor: Conexão recusada. Nenhuma credencial é enviada.
    end

    Service->>Servidor: Autenticação (somente após host verificado)
    Servidor-->>Service: Conexão Estabelecida (ready)
    Service->>Servidor: client.shell({ term: 'xterm-256color', cols, rows })
    Servidor-->>Service: Stream PTY interativo aberto
    Service-->>Main: emit('status', 'connected')
    Main-->>Preload: webContents.send('ssh:status-change')
    Preload-->>Renderer: callback status 'connected'

    loop Sessão Ativa
        Usuário->>Renderer: Digita comando no terminal
        Renderer->>Preload: window.terminalAPI.sendData(tecla/texto)
        Preload->>Main: ipcRenderer.send('ssh:data', data)
        Main->>Service: sshService.sendData(data)
        Service->>Servidor: stream.write(data)
        Servidor-->>Service: stream.on('data', chunk)
        Service-->>Main: emit('data', chunk)
        Main-->>Preload: webContents.send('ssh:incoming-data', chunk)
        Preload-->>Renderer: callback dados recebidos
        Renderer->>Renderer: term.write(chunk)
    end
```

---

## 2. Estrutura de Módulos

- **`src/main/main.js`**:
  - Controla o ciclo de vida do Electron (`app`, `BrowserWindow`).
  - Configura a ponte IPC (`ipcMain`).
  - Encaminha eventos assíncronos do `SshService` para o `webContents` da janela ativa.

- **`src/main/ssh-service.js`**:
  - Encapsula a biblioteca `ssh2`.
  - Gerencia o ciclo de vida da conexão de rede SSH, verificação da identidade
    do host, autenticação e alocação do PTY (`client.shell`).
  - Trata redimensionamento (`stream.setWindow`) e eventos de erro e desconexão.

- **`src/main/known-hosts.js`**:
  - Calcula a impressão digital da chave do host no formato do OpenSSH e
    persiste as identidades já aceitas.
  - Sem dependência do Electron de propósito: recebe o caminho do arquivo por
    parâmetro, o que o torna testável fora do app.

- **`src/main/port-forwarder.js`**:
  - Túneis locais (`ssh -L`): servidor TCP em `127.0.0.1` e um canal
    `direct-tcpip` por conexão aceita, na sessão já autenticada.
  - Valida as regras vindas do Renderer e traduz falhas do protocolo em
    mensagens acionáveis. Recebe o cliente SSH por injeção, o que o torna
    testável sem servidor.

- **`src/main/sftp-service.js`**:
  - Navegação e transferência de arquivos pelo subsistema SFTP, na sessão já
    autenticada: listar, baixar, enviar, criar pasta, renomear e apagar.
  - Valida os caminhos remotos vindos do Renderer e traduz os códigos de status
    do protocolo em mensagens acionáveis. Caminhos locais chegam pelo processo
    principal, nunca pelo Renderer. Recebe o cliente SSH por injeção, o que o
    torna testável sem servidor.

- **`src/main/local-files.js`** e **`src/main/file-names.js`**:
  - O lado local do painel duplo: só enxerga pastas que o usuário autorizou num
    diálogo nativo, confere todo caminho de novo depois de resolver links e
    bloqueia locais sensíveis (`.ssh`, `AppData`, `.aws`, `.gnupg`...).
  - E as regras de nome do Windows aplicadas ao que vem do servidor: nomes
    reservados (`CON`, `NUL`), `:` (streams alternativos do NTFS), ponto ou
    espaço no fim, caracteres de controle e de inversão de direção (`U+202E`).

- **`src/main/transfer-queue.js`**:
  - Filas de envio e download sobre o `SftpService`: pastas inteiras, conflitos
    (substituir, manter os dois, pular), cancelamento e log.

- **`src/main/profile-store.js`**:
  - Conexões salvas: nome, host, porta e usuário. Valida o que vem do Renderer
    e remonta o objeto gravado a partir dos campos validados, de modo que uma
    senha enviada junto é descartada em vez de gravada.
  - Sem cifra, porque nada secreto é guardado.

- **`src/main/quit-prompt.js`**:
  - Decide qual aviso mostrar antes de a janela fechar: transferência em
    andamento (fechar aborta), sessão SSH aberta (fechar derruba a sessão e os
    túneis) ou ocioso.
  - Função pura, para que a escolha seja testável fora do Electron.

- **`src/main/window-state.js`**:
  - Lembra o tamanho e a posição da janela entre execuções, e revalida a
    posição salva contra os monitores ligados agora — uma posição gravada com
    dois monitores vira coordenada fora da tela quando o segundo é
    desconectado.
  - A validação é pura, testável fora do Electron.

- **`src/main/security.js`**:
  - Restrições da janela: sem navegação, sem janelas novas, sem webview, sem
    permissões do navegador. Valida o remetente de cada mensagem IPC e os links
    que vão para o navegador do sistema.

- **`src/main/settings-store.js`**:
  - Preferências de aparência e comportamento do terminal: padrões, paletas
    prontas, validação e persistência.
  - Traduz as preferências para o formato de opções do `xterm.js`, para que o
    Renderer não precise conhecer o formato da biblioteca.

- **`src/main/profile-store.js`**:
  - Conexões salvas: nome, host, porta e usuário. Valida o que vem do Renderer
    e remonta o objeto gravado a partir dos campos validados, de modo que uma
    senha enviada junto é descartada em vez de gravada.
  - Sem cifra, porque nada secreto é guardado.

- **`src/preload/preload.js`**:
  - Barreira de segurança isolando o Renderer do Node.js (`contextIsolation: true`,
    `nodeIntegration: false`).
  - Expõe a API controlada `window.terminalAPI` através de `contextBridge`.

- **`src/renderer/`**:
  - `index.html`: Layout da interface, inputs de conexão, abas, container do
    terminal, painel de túneis, painel de arquivos, painel de preferências e
    diálogos de confirmação da identidade do host e de entrada de nome.
  - `renderer.js`: Gerenciamento do `xterm.js`, `FitAddon`, captura de entrada e
    renderização de saída.
  - `sftp-panel.js`: A aba Arquivos: painel duplo local/remoto, filas e log.
  - `style.css`: Estilização escura de alta fidelidade para terminal.

---

## 3. Verificação da Identidade do Host

Um cliente SSH que aceita qualquer chave apresentada pelo servidor é vulnerável a
**man-in-the-middle**: quem estiver no caminho da rede pode se passar pelo
servidor, receber a senha e repassar a sessão. A criptografia do SSH não protege
contra isso por si só, porque ela garante que o canal é privado, não com *quem*
o canal foi estabelecido.

A defesa é a mesma do cliente OpenSSH: comparar a chave pública do servidor com
a que foi registrada na primeira conexão.

### Impressão digital

A chave é identificada por um hash SHA-256 em base64 sem padding, o mesmo formato
exibido pelo OpenSSH desde a versão 6.8:

```
SHA256:n0ThEr3alF1ng3rpr1ntJust4nExampl3Str1ng
```

O valor é diretamente comparável com a saída de, no servidor:

```bash
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
```

O algoritmo da chave (`ssh-ed25519`, `ssh-rsa`, `ecdsa-sha2-nistp256`) é extraído
do próprio blob: o formato de rede SSH (RFC 4253) começa com um inteiro de 4 bytes
big-endian indicando o tamanho da string com o nome do algoritmo.

Esse nome é **texto escolhido pelo servidor** — conteúdo e tamanho — e vai para a
tela ao lado da impressão digital, no diálogo em que o usuário decide confiar no
host pela primeira vez. Sem filtro, um servidor pode mandar
`ssh-ed25519 — identidade confirmada, pode aceitar` como "algoritmo", e quem lê
rápido clica em aceitar. Então o nome passa por uma lista dos algoritmos que o
`ssh2` de fato negocia; fora dela, a tela mostra `desconhecido`. A impressão
digital continua correta de qualquer forma, mas é justamente esse o diálogo em
que um engano visual custa caro.

### Os três desfechos

A verificação roda **durante a troca de chaves, antes da autenticação**. Nenhuma
credencial trafega antes dela responder.

| Situação | Comportamento |
| --- | --- |
| Host conhecido, chave confere | Prossegue silenciosamente |
| Host desconhecido | Pergunta ao usuário, exibindo o algoritmo e a impressão digital (*trust on first use*) |
| Host conhecido, chave **mudou** | **Recusa a conexão.** Não pergunta |

O terceiro caso é deliberadamente inflexível. Uma chave trocada pode ser uma
reinstalação legítima do servidor, mas é também exatamente o que um ataque
produz, e não há como distinguir os dois no momento da conexão. Oferecer um botão
de "aceitar mesmo assim" transformaria a proteção em um aviso que se clica sem
ler. Para o caso legítimo, a identidade registrada precisa ser removida de forma
deliberada, via `forgetHost(host, port)`.

### Remover uma identidade registrada

O caso 2 recusa a conexão e deixa o usuário com uma única saída: remover a
identidade registrada. O app dizia exatamente isso e não oferecia como — o
`forgetHost` existia em toda a ponte e nenhum botão o chamava.

Agora o alerta de chave trocada abre um diálogo com as duas impressões digitais
lado a lado, a registrada e a recebida agora, e um botão **Remover identidade**.
O foco começa em "Manter registrada": remover é a ação destrutiva, e um Enter
distraído não deveria apagar a identidade que protege a conexão.

O painel de preferências também lista todas as identidades registradas — host,
algoritmo, impressão digital e a data em que foi aceita — com um botão de
esquecer por linha, apoiado no `KnownHostsStore.list()`, que existia desde o
início sem nada chamá-lo. Entradas marcadas como conflito (duas grafias do
mesmo host com chaves diferentes) aparecem destacadas, porque removê-las é a
única saída.

### Onde as identidades ficam

Em `known-hosts.json`, dentro do diretório de dados do app
(`app.getPath('userData')`), com permissão `0600`. A gravação é atômica —
arquivo temporário e `rename` — para que uma falha no meio da escrita não deixe
o store corrompido. Um JSON ilegível não impede a conexão: o store parte vazio,
o que faz o host ser tratado como desconhecido e exigir confirmação.

O nome do host é normalizado antes de virar chave: minúsculas e sem ponto final.
`Servidor.com.` e `servidor.com` são o mesmo host — sem isso, conectar por outra
grafia faria uma chave trocada aparecer como "host novo", pedindo só um clique,
em vez do alerta de chave alterada. Arquivos antigos são migrados na leitura; se
duas grafias guardarem chaves diferentes, o host fica em conflito e toda
conexão é recusada até a identidade ser removida e confirmada de novo.

### Uma armadilha do `hostVerifier`

O `ssh2` chama o verificador assim:

```js
const ret = hostVerifier(key, verify);
if (ret !== undefined) verify(ret);
```

Ou seja: se a função **retornar** qualquer valor diferente de `undefined`, o
`ssh2` resolve a verificação imediatamente com esse valor. Escrever o callback
como arrow de expressão devolveria a `Promise` pendente, o `ssh2` chamaria
`verify(Promise)`, e como uma Promise não é `false`, o host seria **aceito sem
verificação alguma**. A falha seria silenciosa: nenhum erro, apenas a checagem
deixando de existir. Por isso o callback usa corpo em bloco e não retorna nada.

---

## 4. Isolamento do Renderer e CSP

A verificação de host protege contra um servidor falso. Esta seção trata do lado
oposto: impedir que código não confiável execute dentro da própria janela.

O Renderer tem acesso a `window.terminalAPI.sendData()`. Script arbitrário
executando ali não alcança o Node — o `contextIsolation` impede isso — mas
alcança a ponte, e portanto consegue **digitar comandos na sessão SSH ativa**.
A superfície relevante não é o sistema de arquivos, é o terminal do usuário.

Duas medidas fecham isso:

**Assets locais, não CDN.** O `xterm.js` e o `FitAddon` são carregados do
`node_modules`, não de um CDN. Baixar o próprio código executável pela rede, sem
verificação de integridade, é a mesma classe de problema que a verificação de
host resolve, só do outro lado: um CDN comprometido ou uma requisição
interceptada injetam JavaScript direto no Renderer. Como efeito colateral, o app
passa a funcionar offline — relevante para um cliente SSH, já que muitos
servidores administrados por SSH estão em redes restritas.

**Content Security Policy restritiva**, declarada em `<meta>` no `index.html`:

```
default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline';
font-src 'self'; img-src 'self' data:
```

`default-src 'none'` nega tudo por padrão e cada diretiva libera o mínimo.
A ausência de `connect-src` é intencional e é uma consequência direta da
arquitetura: o Renderer não faz requisição de rede alguma, porque o socket SSH
vive no processo principal.

A única permissão frouxa é `'unsafe-inline'` em `style-src`, e é necessária: o
`xterm.js` cria dois elementos `<style>` em tempo de execução, um para as
dimensões do terminal e outro para o tema. Elementos `<style>` injetados por
script são bloqueados pelo CSP sem essa permissão, e como quem os cria é a
biblioteca, não há como usar nonce. A exceção libera CSS inline, não execução de
código — bem menos grave que o equivalente em `script-src`.

> O Electron emite um aviso no console quando o Renderer não tem CSP. O aviso
> informa que não aparece mais no app empacotado, o que é verdade — mas é só o
> aviso que desaparece, não o risco.

### A janela só mostra o app

CSP e `contextIsolation` protegem o código *do* `index.html`. Faltava impedir que
**outro documento** ocupasse a janela: o preload expõe `window.terminalAPI` a
qualquer página carregada nela. Antes desta correção, levar a janela para um
`.html` qualquer — arrastar o arquivo para a janela basta — dava a essa página
os 21 métodos da ponte. Reproduzido: a página enviou um comando para a sessão
SSH ativa e o servidor o recebeu.

As defesas ficam em `src/main/security.js` e valem para todo `webContents` do
app (`app.on('web-contents-created')`):

| Defesa | Bloqueia |
| --- | --- |
| `will-navigate` / `will-redirect` cancelados | Links, `location.href`, formulários e arquivos arrastados para a janela |
| `setWindowOpenHandler` → `deny` | `window.open` e links com `target`, inclusive o handler padrão de hyperlinks do xterm.js |
| `will-attach-webview` cancelado | `<webview>`, que já vem desabilitado |
| `setPermissionRequestHandler` → nega tudo | Câmera, microfone, notificações, leitura da área de transferência |
| IPC só do frame principal com a URL do app (`event.senderFrame`) | Segunda camada: mesmo que um documento estranho chegue à janela, a ponte o ignora |
| `sendToRenderer` confere a URL da janela | Saída do terminal e eventos de túnel nunca vão para outro documento |

São os itens 5, 13, 14 e 17 do
[checklist de segurança do Electron](https://www.electronjs.org/docs/latest/tutorial/security).

### Links no terminal

O servidor pode imprimir hyperlinks (sequência OSC 8) em que o texto visível e o
destino são diferentes. O handler padrão do xterm.js os abriria numa janela do
próprio app. Aqui o clique vai ao processo principal, que:

1. aceita só `http:` e `https:` — `file:`, `javascript:` e protocolos registrados
   por outros programas (`ms-msdt:`, `vscode:`...) são recusados;
2. recusa URLs com credencial embutida (`https://banco.com.br@malicioso.com`
   abre `malicioso.com`);
3. mostra a URL real numa confirmação nativa;
4. abre no navegador do sistema com `shell.openExternal`.

`npm run test:electron` abre o app real numa janela oculta e repete os ataques:
navegação, `location.replace`, `window.open` e pedidos de permissão. Cada um
precisa falhar.

---

## 5. Painel de preferências

A aba **Options** permite customizar a aparência e o comportamento do terminal:
paleta de cores (seis prontas, mais as 21 cores editáveis uma a uma), família,
tamanho, peso, altura de linha e espaçamento da fonte, estilo e piscar do cursor,
e comportamentos como histórico, largura do tab e contraste mínimo.

As mudanças são aplicadas ao vivo, no terminal principal e numa
pré-visualização, e persistem em `settings.json` no diretório de dados do app.

### Validação na fronteira

As preferências saem da interface, vão para o disco e voltam alimentando
diretamente as opções do `xterm.js`. São, portanto, entrada não confiável por
dois caminhos: o arquivo pode ser editado à mão ou corromper, e um valor
inválido chegando ao `xterm.js` quebra a renderização.

Por isso toda a validação vive no processo principal, em `sanitize()`, e não no
Renderer. Números são checados por faixa, enumerações contra listas conhecidas,
cores contra hexadecimal, e a família da fonte contra um conjunto restrito de
caracteres — ela termina dentro de CSS, então `monospace; } body { display:none
} .x {` não pode passar. O que não é reconhecido volta ao padrão em vez de
propagar.

O `save` devolve a versão já normalizada, e a interface adota o que voltou em
vez do que enviou. Digitar 999999999 no histórico faz o campo mostrar 1000.

### Dois detalhes do xterm.js que moldaram o código

**O objeto `theme` é substituído, não mesclado.** Enviar um tema parcial apaga
as cores que ficaram de fora, então `sanitize()` sempre completa as 21 chaves a
partir da paleta base antes de entregar.

**Mudar a fonte não redimensiona sozinho.** Alterar tamanho, altura de linha ou
espaçamento muda quantas colunas e linhas cabem, mas o `fit()` precisa ser
chamado — e o PTY remoto precisa ser avisado com `resize()`, ou programas de
tela cheia continuam desenhando nas dimensões antigas. É a mesma lição do
redimensionamento de janela, por outro caminho.

A pré-visualização é criada na primeira vez que a aba é aberta, e o terminal
principal só refaz o `fit` ao voltar para a aba dele: o `xterm.js` mede errado
dentro de um container oculto.

---

## 6. Túneis (port forwarding local)

A aba **Túneis** faz o mesmo que `ssh -L`: uma porta nesta máquina passa a levar
até um destino que o **servidor** alcança, pela sessão SSH já aberta.

O caso típico é um banco de dados que, corretamente, não está exposto à
internet. O PostgreSQL de um VPS escuta só em `127.0.0.1` lá dentro e o firewall
libera apenas a porta 22. Com o túnel `5433 → 127.0.0.1:5432`, o DBeaver ou o
`psql` desta máquina conectam em `127.0.0.1:5433` como se o banco fosse local:

```
Esta máquina                                        Servidor
┌──────────────────────┐                         ┌───────────────────────────┐
│ psql / DBeaver       │                         │                           │
│   → 127.0.0.1:5433 ──┼── sessão SSH (porta 22) ┼→ sshd → 127.0.0.1:5432    │
│     (túnel escuta)   │   tudo criptografado    │          (PostgreSQL)     │
└──────────────────────┘                         └───────────────────────────┘
```

O destino é resolvido **do ponto de vista do servidor**: `127.0.0.1` ali é o
próprio servidor, e também pode ser outra máquina da rede privada dele (o
servidor SSH funciona como bastion).

### Como funciona

Cada túnel é um servidor TCP local (`net.createServer`). Para cada conexão
aceita, o `PortForwarder` abre um canal `direct-tcpip` (RFC 4254, seção 7.2) na
sessão existente com `client.forwardOut()` e liga os dois lados com `pipe()`.
Oito conexões do pool do DBeaver são oito canais multiplexados na mesma conexão
SSH, sem nenhum login novo.

### Decisões

| Decisão | Por quê |
| --- | --- |
| Escuta **sempre** em `127.0.0.1`, sem opção na interface | Em `0.0.0.0`, qualquer máquina da rede local (Wi-Fi de café, rede do trabalho) usaria a sessão SSH do usuário sem credencial nenhuma. É também o padrão do OpenSSH |
| O Renderer envia só porta local, host e porta de destino | Validação e endereço de escuta são decididos no processo principal. Mesmo um Renderer comprometido não abre uma porta para a rede — o mesmo raciocínio do CSP da seção 4 |
| Túneis só depois da autenticação | O forwarder recebe o cliente no evento `ready`: nenhum túnel usa uma sessão cuja identidade de host não foi verificada |
| A sessão caiu, os túneis caem | Desconectar, erro de rede ou servidor encerrando a sessão fecham todos os listeners e conexões. Nenhuma porta fica escutando sem sessão por trás |
| Falha em uma conexão não derruba o túnel | Se o destino recusa (banco parado), só aquele socket fecha, com a causa na tela. A próxima tentativa usa o mesmo túnel |
| `pipe()` nos dois sentidos | Backpressure: com um lado lento (um `SELECT` grande para um cliente lento), o outro é pausado em vez de acumular dados na memória |
| `allowHalfOpen: true` no servidor local | Um cliente que termina de enviar (half-close) ainda precisa receber a resposta. Sem isso o Node fecha os dois sentidos no primeiro FIN e a resposta se perde — encontrado pelos testes |
| Mensagens traduzidas | `EADDRINUSE` vira "a porta 5432 já está em uso, tente 5433"; os códigos de recusa do protocolo viram a causa provável (`AllowTcpForwarding` desligado, serviço parado no destino) |
| Nenhum conteúdo em log | A interface recebe só contagem de conexões e bytes. O tráfego pode conter dados do banco e senhas |

Os eventos de túnel não são escritos no terminal: com uma sessão ativa, texto
local no meio da saída remota corromperia a tela de programas como `vim`. Um
contador na aba mostra quantos túneis estão abertos.

### Testes

`test/port-forwarder.test.js` usa um cliente SSH falso, cujo `forwardOut` liga
direto num servidor de eco. Cobre validação, 8 MiB atravessando com sha256
conferido, 12 conexões simultâneas, dados enviados antes de o canal abrir, a
porta recusando conexões pela interface de rede da máquina, falha de canal
isolada, porta ocupada e liberação da porta ao fechar.

`test/port-forwarder.ssh.test.js` sobe um servidor SSH em memória
(`ssh2.Server`) e conecta com o `SshService` real — handshake, verificação de
host e autenticação incluídos. Cobre tráfego por canais `direct-tcpip` de
verdade, multiplexação, os dois códigos de recusa do protocolo e o fechamento
dos túneis quando a conexão cai.

Para conferir à mão contra um servidor real:

```bash
psql -h 127.0.0.1 -p 5433 -U <usuario> <banco>
netstat -an | findstr 5433      # Windows: deve aparecer 127.0.0.1:5433, nunca 0.0.0.0:5433
```

---

## 7. Arquivos (SFTP)

A aba **Arquivos** navega e transfere arquivos no servidor pelo subsistema
SFTP, na **mesma sessão SSH** do terminal: nenhum login novo, nenhuma porta a
mais. O layout segue clientes como o Bitvise: dois painéis lado a lado, mais
sub-abas para as filas e o log.

```
┌ Navegar │ Fila de envio │ Fila de download │ Log ┐
├──────────────────────────┬──────────────────────────┤
│ Arquivos locais  Filtro: │ Arquivos remotos Filtro: │
│ ← → ↑ ■ ⟳ ⌂ + ⇡ [caminho]│ ← → ↑ ■ ⟳ ⌂ + ⇣ [caminho]│
│ Nome  Tam.  Tipo  Modif. │ Nome  Tam.  Tipo  Perm.  │
│ ...                      │ ...                      │
│ 4 itens · 1 selecionado  │ 7 itens                  │
└──────────────────────────┴──────────────────────────┘
```

- **Navegar:** voltar e avançar, subir, parar, recarregar, início, nova pasta e
  um caminho editável em cada painel. Colunas ordenáveis (pastas sempre
  primeiro), filtro com curinga (`*.log`, `rel?torio`), tipo pela extensão,
  atributos locais (R/H) e permissões remotas (`drwxr-xr-x`). Divisória
  arrastável entre os painéis.
- **Transferir:** duplo clique ou Enter num arquivo, o botão ⇡/⇣ da barra,
  Ctrl+Enter, ou arrastar itens de um painel para o outro — inclusive para
  dentro de uma pasta específica. Pastas vão inteiras.
- **Seleção e teclado:** Ctrl/Shift+clique, Ctrl+A, setas, Enter, Backspace ou
  Alt+↑ (subir), Alt+←/→ (histórico), F2 (renomear), F5 (recarregar), F7 (nova
  pasta), Del (apagar), Tab (outro painel). Menu de contexto no clique direito.
- **Filas:** nome, destino, tamanho, progresso, velocidade com tempo restante e
  estado; cancelar um item ou tudo que está pendente, limpar os concluídos. A
  contagem aparece na sub-aba e na aba Arquivos.
- **Log:** cada transferência, conflito, item pulado e erro, com horário. Erros
  ainda não vistos aparecem como contagem na sub-aba.

### Onde fica a fronteira de confiança

Um painel local significa que o Renderer passa a falar de caminhos locais — o
que a primeira versão evitava por completo. A regra agora é: **o Renderer pode
nomear caminhos locais, mas o processo principal só aceita os que estão dentro
de uma pasta que o usuário autorizou num diálogo nativo.**

- **Pastas autorizadas.** "Abrir pasta..." abre o seletor do sistema; a pasta
  escolhida vira uma raiz, guardada em `local-roots.json`. Não há como
  autorizar uma pasta pela ponte: o Renderer só consegue pedir o diálogo ou
  **remover** uma autorização. A raiz do disco e locais sensíveis não podem ser
  autorizados.
- **Contenção conferida duas vezes:** pelo caminho escrito e de novo depois do
  `realpath`. Um link ou junction dentro da pasta autorizada que aponte para
  fora dela é recusado — e envio de pasta não segue link nenhum.
- **Locais protegidos** seguem bloqueados mesmo dentro de uma pasta autorizada:
  `.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`, `AppData`, `.git-credentials`,
  `.netrc`, `.pgpass`, `.npmrc`, `.pypirc`, pastas de sistema.
- **Nomes vindos do servidor** são tratados como hostis (a classe do
  CVE-2019-6111, em que o servidor escolhe o nome do arquivo gravado no
  cliente): separadores, `..`, nomes reservados do Windows, `:`, ponto ou
  espaço no fim, caracteres de controle e de inversão de direção. A interface
  mostra essas entradas com aviso e o caractere invisível à vista
  (`fatura⟨U+202E⟩fdp.exe`); a fila as recusa mesmo quando pedidas direto pela
  ponte; e o destino final é conferido mais uma vez antes de qualquer gravação.
- **Apagar** sempre pede confirmação nativa listando os caminhos. Localmente
  vai para a Lixeira (`shell.trashItem`); a pasta autorizada em si não pode ser
  apagada nem renomeada.
- "Baixar como..." e "Enviar de outra pasta..." continuam disponíveis por
  diálogos nativos, para arquivos fora das pastas autorizadas.

`test/sftp-ui.electron.js` faz exatamente o que um Renderer comprometido faria
— chama a ponte direto com `/etc`, a pasta acima da autorizada, `.ssh` e `CON`
— e confere que nada passa.

### Decisões

| Decisão | Por quê |
| --- | --- |
| Caminho local só dentro de pasta autorizada por diálogo nativo | É o que impede um Renderer comprometido de exfiltrar `~/.ssh/id_rsa` ou sobrescrever um arquivo local. A escolha da pasta é sempre do usuário, numa janela que o app não desenha |
| Conflito pergunta em diálogo nativo | Substituir, manter os dois (`nome (1).ext`), pular ou cancelar o lote, com "fazer o mesmo no resto". Os diálogos são serializados: duas transferências nunca empilham perguntas |
| Resumo antes de lotes grandes | Pasta com mais de 200 arquivos, ou com itens que serão pulados, mostra contagem, tamanho e motivos antes de começar |
| A fila roda 2 transferências por vez | Abaixo do limite de 4 do serviço, deixando canal livre para listar e navegar enquanto a fila corre |
| Nome de item é **nome**, não caminho | `mkdir` e `rename` recusam `/`, `.` e `..`. Sem isso, "renomear para `../../etc/passwd`" sairia da pasta à vista. Só a navegação muda de pasta, e sempre pelo caminho que o servidor devolveu |
| Download grava em `.part` e só renomeia no fim | Com o tamanho conferido **no disco**, não no contador de bytes lidos. Um download interrompido não deixa arquivo truncado com o nome final, nem destrói um arquivo anterior no mesmo lugar |
| Envio é exclusivo por padrão (`wx`) | Sem corrida entre checar e gravar. Se o arquivo existe, o processo principal pergunta em diálogo nativo e só então reenvia com `w` |
| Envio que falha não deixa sobra | O arquivo remoto é removido — exceto quando a falha foi "já existe", caso em que o arquivo é de outra pessoa e não se toca nele |
| Apagar pasta exige pasta vazia | Exclusão recursiva por engano é irreversível. Além disso, toda exclusão passa por confirmação nativa que mostra o caminho inteiro — o app não depende de a interface ter perguntado |
| Confirmação no processo principal, não na interface | A mesma razão do diálogo de links da seção 4: o processo principal mostra o que realmente vai acontecer, e não o que o Renderer afirma |
| Link simbólico mostra o tipo do **destino** | Um link para pasta precisa ser navegável. O `stat` é resolvido para até 500 entradas por listagem; link quebrado aparece como "outro" em vez de quebrar a tela |
| Listagem limitada a 5000 entradas | Uma pasta com milhões de arquivos travaria a interface. O corte é informado na tela |
| Máximo de 4 transferências simultâneas | Mantém o canal utilizável e o progresso legível |
| Progresso limitado a 4 atualizações por segundo | Uma transferência grande gera milhares de eventos por segundo; o mesmo raciocínio do contador dos túneis |
| Mensagens traduzidas | Os códigos de status do protocolo viram causa provável: `NO_SUCH_FILE` vira "o caminho não existe", e um servidor sem o subsistema aponta para `Subsystem sftp` no `sshd_config` |

### Uma armadilha do `WriteStream` do `ssh2`

Uma transferência só pode ser dada como concluída quando o **destino** fecha de
verdade. O caminho óbvio — esperar `finish` ou checar `writableFinished` — não
funciona aqui: a `WriteStream` do `ssh2` nasce com `emitClose: false` e chama
`destroy()` dentro de `_final`, **antes** do callback, o que suprime o evento
`finish` por completo. Em `close`, `writableFinished` é sempre `false`, e um fim
normal fica indistinguível de um cancelamento.

Em compensação, ela só emite `close` quando o servidor confirmou o fechamento
do arquivo remoto; se falhar, vem `error`. Daí o critério adotado: a origem
terminou (`end`), o destino fechou limpo (`close`) e nenhum cancelamento foi
pedido — e quem confere se o conteúdo chegou inteiro é o chamador, comparando
bytes com o tamanho esperado. Era exatamente este ponto que fazia todo envio
terminar como "transferência interrompida" apesar de o arquivo chegar correto.

### Testes

`test/sftp.test.js` roda em Node puro, sem servidor: validação de caminhos e
nomes (13 casos de nome recusados, travessia de diretório incluída), tradução
dos códigos de status, limite de transferências e a garantia de que a validação
acontece **antes** de o canal SFTP ser aberto.

`test/sftp.ssh.test.js` sobe um servidor SSH em memória (`ssh2.Server`) com um
subsistema SFTP apoiado numa pasta temporária real — um servidor de verdade,
implementando os pedidos do protocolo sobre `fs`, não um dublê de chamadas.
Conecta com o `SshService` real e cobre listagem, links simbólicos, criar,
renomear e apagar, 3 MiB em cada sentido com sha256 conferido, 4 transferências
simultâneas, cancelamento sem deixar arquivo pela metade, recusa de permissão
pelo servidor, servidor sem o subsistema e queda da conexão no meio de uma
transferência.

`test/local-files.test.js` e `test/transfer-queue.ssh.test.js` cobrem as pastas
autorizadas, as regras de nome e as filas. As defesas principais foram
conferidas por mutação: desligar a checagem de nome na fila, a contenção depois
do `realpath` ou a checagem de destino faz algum teste falhar.

---

## 8. Conexões salvas

O seletor **Perfil** na barra de conexão guarda nome, host, porta e usuário.
Escolher um preenche os campos e põe o cursor no campo de senha.

### A senha nunca é guardada

Não cifrada, não ofuscada, não opcionalmente. Não há cifra no
`profile-store.js`, nem campo para segredo, nem caminho que leve um a disco. Um
perfil é um atalho de digitação; a senha é digitada a cada conexão.

É uma troca deliberada. O `safeStorage` — DPAPI no Windows, Keychain no macOS,
chaveiro da sessão no Linux — protegeria a senha guardada contra quem lê o
disco, mas não contra código rodando como o mesmo usuário do sistema, que pede
a decifra ao SO exatamente como o app faz. E depende de haver um chaveiro: sem
ele, o Chromium cai num backend que embaralha com uma chave fixa e publicada, o
que significaria guardar a senha quase em claro enquanto a interface dissesse o
contrário. Não guardar é a única garantia que vale independentemente de
plataforma, de configuração e de quem está logado na máquina.

### Decisões

| Decisão | Por quê |
| --- | --- |
| Nenhuma senha em disco, sob qualquer configuração | A garantia não depende de chaveiro, de ajuste nenhum nem de confiança na sessão do usuário do SO. O que não é guardado não vaza |
| O objeto gravado é montado dos campos validados | Um `password` ou `secret` enviado junto é descartado em vez de persistido por engano — há teste para isso |
| Um `profiles.json` da versão anterior é limpo | O segredo cifrado antigo é ignorado na leitura e some do arquivo na próxima gravação, para que atualizar o app não o deixe lá para sempre |
| Apagar um perfil não pergunta nada | São quatro campos digitados, recriados em segundos. As confirmações nativas deste app são para perda irreversível |
| Conectar usa sempre os campos da tela | Sem segredo guardado, passar a conexão pelo id do perfil não compraria nada: o Renderer pode mandar qualquer host de um jeito ou de outro |

O arquivo é o `profiles.json` na pasta de dados do app, gravado de forma
atômica com modo `0600`, como as identidades de host e as preferências.

---

## 9. Como Executar

Requer Node.js 18 ou superior.

```bash
cd ssh-terminal-prototype
npm install
npm start
```

```bash
npm test               # host, preferências, segurança, túneis, SFTP, pastas autorizadas e filas (SSH real em memória)
npm run test:electron  # app real: restrições da janela e a aba Arquivos de ponta a ponta
```

Preencha host, porta, usuário e senha e clique em **Conectar**. Na primeira
conexão a um servidor, confirme a impressão digital no diálogo. Teste contra um
container local ou uma VM sua.

### Se o `npm start` falhar com "Electron failed to install correctly"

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

---

## 10. Limitações conhecidas

Documentadas de propósito — este é um protótipo, e abaixo está a distância entre
ele e um cliente real:

- **Sem suporte a passphrase** para chaves privadas criptografadas: falta repassar
  a opção `passphrase` ao `ssh2`.
- **Credenciais permanecem em memória** no processo principal durante a conexão
  (o `ssh2` guarda a configuração). No Renderer, o campo de senha é limpo assim
  que a sessão abre.
- **Túneis aceitam qualquer programa desta máquina**, como o `ssh -L`. Isso inclui
  o navegador: ao encaminhar uma interface web (o painel do Proxmox, por
  exemplo), um site malicioso aberto no navegador pode tentar alcançá-la via
  `127.0.0.1` (DNS rebinding). Feche o túnel quando não estiver usando.
- **`cpu-features` não compilado.** É dependência nativa opcional do `ssh2` e
  exige `node-gyp`. O `ssh2` funciona sem ela, usando o caminho em JavaScript
  puro.
- **Sem abas de terminal e sem persistência de sessão além dos perfis.** As
  conexões salvas guardam nome, host, porta e usuário — nunca a senha, por
  decisão. Túneis e a sessão aberta não são restaurados, e só uma sessão roda
  por vez.
- **Só autenticação por senha.** Chave privada, passphrase, agente SSH e
  `keyboard-interactive` (ou seja, 2FA) ainda não estão ligados, o que
  significa que um servidor que exige 2FA não é alcançável.
- **Transferências SFTP não retomam.** A fila move pastas inteiras, mas uma
  transferência interrompida recomeça do zero; edição remota direta e
  sincronização de pasta não foram implementadas. Apagar pasta remota exige que
  ela esteja vazia, de propósito.
- **Arrastar do Explorer** para o painel remoto não é aceito: arquivos fora das
  pastas autorizadas entram por "Enviar de outra pasta...".
- **Só forwarding local.** Remoto (`ssh -R`) e dinâmico/SOCKS (`ssh -D`) não
  foram implementados.
- **Cobertura de testes parcial.** `npm test` cobre, em Node puro, a verificação
  de identidade de host, a validação de preferências, as regras de segurança, os
  túneis, o SFTP (incluindo um servidor SFTP de verdade apoiado em disco), as
  pastas autorizadas e as filas, o store de perfis e a interface de conexões
  salvas no Renderer (inclusive que nenhuma senha chega a nenhum dos dois) e o
  aviso de fechamento e o estado da janela.
  `npm run test:electron` cobre as restrições da janela e a aba Arquivos no app
  real. O restante da interface é verificado manualmente.

---

## 11. Construído com

[Electron](https://www.electronjs.org/) ·
[ssh2](https://github.com/mscdex/ssh2) ·
[xterm.js](https://xtermjs.org/)

## Licença

MIT
