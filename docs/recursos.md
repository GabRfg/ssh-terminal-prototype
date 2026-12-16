# Recursos

*[Arquitetura](arquitetura.md) · [Segurança](seguranca.md) · [Recursos](recursos.md) · [Armadilhas](armadilhas.md) · [Testes](testes.md) · [← README](../README.md)*

O que o app faz além de abrir um shell, e por que cada decisão foi tomada desse jeito.

As armadilhas de biblioteca que moldaram este código estão em [Armadilhas](armadilhas.md); a cobertura de testes, em [Testes](testes.md).

---

## Layout: rail de conexões

A janela é dividida em duas colunas. O **rail** de 240 px à esquerda responde
"qual servidor": as conexões salvas, que antes viviam num `<select>` escondido
na barra superior, com a bolinha verde na que está com sessão aberta. O rodapé
do rail tem **Identidades** e **Preferências**. A **área de trabalho** à direita
tem uma barra só — abas Terminal, Túneis e Arquivos à esquerda, estado da sessão
e Desconectar à direita — e o rodapé de status.

O formulário de conexão virou um painel como os outros, aberto por "Nova
conexão" ou ao escolher um perfil. Antes ele ocupava ~92 px permanentes, mesmo
depois de conectado, quando os campos já não serviam para nada.

Três coisas diferentes deixaram de estar amontoadas: perfis (o rail),
identidades de host (painel próprio, porque é segurança) e aparência
(Preferências).

### Decisões — layout

| Decisão | Por quê |
| --- | --- |
| Os ids dos elementos não mudaram, só o lugar no DOM | `host`, `port`, `btnConnect` e companhia continuam os mesmos, então a reestruturação não tocou na lógica nem nos testes que já existiam. Só o `profileSelect` saiu, porque a lista do rail ocupa o lugar dele |
| Conectar troca para o terminal sozinho | Ficar no painel de conexão depois de conectar não serve a ninguém |
| A contagem de identidades vem da mesma carga da lista | Sem segunda chamada ao processo principal só para o número do rail |
| O rodapé mostra os atalhos | Copiar, colar e buscar são recursos que ninguém encontra sem serem ditos. Um recurso que não se descobre não existe |
| `color-scheme: dark` e barras de rolagem com tema | No Windows o Chromium desenha os controles nativos na variante clara. A `.xterm-viewport` usa `overflow-y: scroll`, então o trilho existe mesmo sem nada para rolar — era uma faixa branca permanente na borda direita do terminal |
| `min-width: 0` nos painéis e no terminal | Sem isso o conteúdo de um painel define a largura da janela em vez de caber nela |
| `.hidden` continua escopada por classe | Não há `.hidden` genérica neste CSS; cada elemento tem a sua regra. O `renderer-html.test.js` falha se alguém marcar um elemento como escondido sem escrever a regra — foi assim que a barra de busca nasceu permanentemente visível |

---

## Addons do xterm

O `xterm.js` vem com o mínimo; três addons mudam bastante o uso diário. Todos
carregam por `<script>` a partir do `node_modules`, como o `addon-fit` — nunca
de CDN, pelo mesmo motivo do resto do app — então o CSP não muda.

Cada um é carregado **depois** do `term.open()`, porque o WebGL precisa do
elemento já no DOM, e cada um entra em `try/catch`: num ambiente sem GPU o
terminal continua funcionando com o renderizador padrão em vez de a janela
abrir em branco.

**`addon-webgl`** — renderização por GPU, com ganho visível a olho nu em saída
pesada (`cat` de arquivo grande, `tail -f` movimentado).

**`addon-search`** — Ctrl+Shift+F abre uma barra no canto do terminal, com
busca enquanto se digita, Enter e Shift+Enter para navegar, contagem
`3/17`, e os botões `Aa` (diferenciar maiúsculas) e `.*` (expressão regular).
A barra fica fora do fluxo (`position: absolute`) de propósito: ocupar espaço
mudaria as dimensões do terminal e exigiria avisar o PTY a cada abertura.

**`addon-unicode11`** — sem ele, CJK e emoji têm largura errada e a tela
corrompe de verdade, porque o terminal e o programa remoto discordam de quantas
colunas cada caractere ocupa. Depois de carregar,
`term.unicode.activeVersion = '11'`.

### A armadilha do WebGL

É o detalhe que decide se esse addon é melhoria ou defeito. O navegador pode
descartar o contexto WebGL a qualquer momento — troca de GPU, suspensão da
máquina, driver reiniciando. Sem tratar `onContextLoss`, o terminal fica **em
branco** e só volta reabrindo o app.

Ao perder o contexto, o addon é descartado (o xterm volta sozinho a desenhar em
DOM, então a tela nunca fica vazia enquanto isso) e uma nova instância é criada
um segundo depois, com teto de três tentativas — um driver instável não pode
virar laço de recriação.

### Decisões — addons

| Decisão | Por quê |
| --- | --- |
| Ctrl+Shift+F, e não Ctrl+F | No shell, Ctrl+F é `forward-char` do readline, e no tmux faz parte do prefixo. Mesmo critério do Ctrl+C: tecla que o processo remoto usa não é sequestrada |
| Versões fixadas em 0.18.0, 0.15.0 e 0.8.0 | São as que declaram `peerDependencies` de `@xterm/xterm@^5.0.0`. As versões acima disso não declaram peer nenhum e miram uma linha do xterm que ainda não é estável |
| Cada addon em `try/catch` próprio | Um ambiente sem GPU não pode impedir a busca de funcionar, nem vice-versa |
| Teto de três tentativas na recriação do WebGL | Sem teto, um driver instável vira laço de `setTimeout` indefinido |
| Expressão regular inválida não é erro do app | Enquanto a pessoa digita `[`, a regex é inválida — a borda vermelha comunica, e nada estoura no console |
| A barra de busca é sobreposta, não empilhada | Mudar o tamanho do terminal exigiria um `fit()` e um `resize()` no PTY a cada abertura e fechamento da barra |

---

## Copiar e colar

O `xterm.js` não implementa área de transferência: ele entrega a seleção e
aceita texto, e o resto é trabalho da aplicação. Aqui:

- **Copiar:** Ctrl+Shift+C, Ctrl+Insert, ou "Copiar" no menu do clique direito.
- **Colar:** Ctrl+Shift+V, Shift+Insert, ou o menu.
- **Ctrl+C e Ctrl+V seguem para o servidor.** Num terminal, Ctrl+C interrompe o
  comando em execução — trocar isso por "copiar" quebraria o uso mais básico de
  um cliente SSH. Por isso o menu da aplicação também não registra esses
  atalhos, nem os de copiar e colar (veja a decisão abaixo).

### Aviso antes de colar várias linhas

A pessoa copia um comando de um site, o texto carrega um `\n` no fim, e o
comando executa antes de ser lido. Não é falha do Electron nem do `ssh2` — é o
terminal fazendo exatamente o que foi mandado, e é a brecha que mais acerta
gente de verdade. iTerm2 e Windows Terminal avisam há anos.

Antes de uma colagem chegar ao PTY, o `paste-guard.js` classifica o texto:

| Situação | Comportamento |
| --- | --- |
| Uma linha, sem caractere de controle | Vai direto |
| Termina com quebra de linha | Pergunta: o comando executaria imediatamente |
| Mais de um comando | Pergunta, dizendo quantos são |
| Contém controles ou sequências de escape | Pergunta, sinalizando o motivo |
| Contém inversão de direção (`U+202E`) | Pergunta — o texto aparece diferente do que será enviado |
| Acima de 1 MiB | **Recusa**, e aponta a aba Arquivos |

O diálogo mostra as primeiras 12 linhas do que será enviado, com a contagem
total, e traz um "Não avisar novamente" que grava a preferência.

### Decisões — copiar e colar

| Decisão | Por quê |
| --- | --- |
| O conteúdo da área de transferência nunca passa pelo Renderer | O Renderer só pede a colagem; quem lê, confere, pergunta e escreve no PTY é o processo principal. A área de transferência pode ter vindo de um gerenciador de senhas, e não há motivo para ela atravessar a janela |
| A confirmação é nativa | A mesma razão do diálogo de links (ver [Segurança](seguranca.md)): ela mostra o que realmente vai ser enviado, e não o que o Renderer afirma |
| O texto exibido passa pelo `displayName` | Um caractere de controle aparece como `⟨U+202E⟩` em vez de agir sobre o que está em volta. Um aviso que pode ser enganado visualmente é pior que nenhum aviso, porque a pessoa confia nele |
| O atalho vive no terminal, não como acelerador de menu | Um acelerador vale para a janela inteira: Ctrl+Shift+V com o foco no campo de senha colaria no PTY. O `attachCustomKeyEventHandler` só roda com o terminal focado. O menu tem os itens, com o atalho no rótulo, para que sejam descobríveis |
| "Não avisar novamente" existe | Sem válvula de escape, quem cola bloco grande o dia inteiro desativa o app mentalmente e passa a clicar sem ler — o oposto do objetivo. É preferência, gravada como as outras |
| Marcar a caixa e cancelar é combinação válida | A preferência é gravada depois da resposta, não junto dela: "não quero isto agora, nem no futuro" é uma intenção legítima |
| Ctrl+Shift+C sem seleção deixa a tecla passar | Consumir a tecla em silêncio faria parecer que o app travou |
| Colagem grande demais é recusa, não pergunta | Não há resposta que torne mandar 1 MiB para um PTY boa ideia, e perguntar sugeriria que há |
| `isConnected` é conferido antes | Colar sem sessão não faz nada em vez de parecer que fez |

---

## Preferências do terminal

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

---

## Túneis (port forwarding local)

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

### Decisões — túneis

| Decisão | Por quê |
| --- | --- |
| Escuta **sempre** em `127.0.0.1`, sem opção na interface | Em `0.0.0.0`, qualquer máquina da rede local (Wi-Fi de café, rede do trabalho) usaria a sessão SSH do usuário sem credencial nenhuma. É também o padrão do OpenSSH |
| O Renderer envia só porta local, host e porta de destino | Validação e endereço de escuta são decididos no processo principal. Mesmo um Renderer comprometido não abre uma porta para a rede — o mesmo raciocínio do CSP (ver [Segurança](seguranca.md)) |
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

---

## Arquivos (SFTP)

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

### Decisões — SFTP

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
| Confirmação no processo principal, não na interface | A mesma razão do diálogo de links (ver [Segurança](seguranca.md)): o processo principal mostra o que realmente vai acontecer, e não o que o Renderer afirma |
| Link simbólico mostra o tipo do **destino** | Um link para pasta precisa ser navegável. O `stat` é resolvido para até 500 entradas por listagem; link quebrado aparece como "outro" em vez de quebrar a tela |
| Listagem limitada a 5000 entradas | Uma pasta com milhões de arquivos travaria a interface. O corte é informado na tela |
| Máximo de 4 transferências simultâneas | Mantém o canal utilizável e o progresso legível |
| Progresso limitado a 4 atualizações por segundo | Uma transferência grande gera milhares de eventos por segundo; o mesmo raciocínio do contador dos túneis |
| Mensagens traduzidas | Os códigos de status do protocolo viram causa provável: `NO_SUCH_FILE` vira "o caminho não existe", e um servidor sem o subsistema aponta para `Subsystem sftp` no `sshd_config` |

---

## Conexões salvas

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

### Decisões — conexões salvas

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
