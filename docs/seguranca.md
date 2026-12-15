# Segurança

*[Arquitetura](arquitetura.md) · [Segurança](seguranca.md) · [Recursos](recursos.md) · [Armadilhas](armadilhas.md) · [Testes](testes.md) · [← README](../README.md)*

Dois lados do mesmo problema: provar que o servidor é quem diz ser, e impedir que código não confiável execute dentro da janela.

A armadilha do `hostVerifier`, que tornaria a primeira metade inútil em silêncio, está em [Armadilhas](armadilhas.md).

---

## Verificação da identidade do host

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

---

## Isolamento do Renderer e CSP

A verificação de host protege contra um servidor falso. A parte abaixo trata do lado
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
