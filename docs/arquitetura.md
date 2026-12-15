# Arquitetura

*[Arquitetura](arquitetura.md) · [Segurança](seguranca.md) · [Recursos](recursos.md) · [Armadilhas](armadilhas.md) · [Testes](testes.md) · [← README](../README.md)*

Como os três processos do Electron se dividem neste app, e o que cada módulo faz.

A regra que organiza tudo: **o Renderer nunca toca em rede, disco ou credencial.** Ele desenha e manda mensagens; quem fala SSH, grava arquivo e decide o que é permitido é o processo principal.

---

## O caminho de uma tecla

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

---

## Estrutura de módulos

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
