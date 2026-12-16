/**
 * Renderer Process - Interface do Terminal com xterm.js
 * e integração com a ponte IPC segura exposta via preload.
 */

document.addEventListener('DOMContentLoaded', () => {
  // Elementos do DOM
  const hostInput = document.getElementById('host');
  const portInput = document.getElementById('port');
  const usernameInput = document.getElementById('username');
  const passwordInput = document.getElementById('password');
  const btnConnect = document.getElementById('btnConnect');
  const profileList = document.getElementById('profileList');
  const profileEmpty = document.getElementById('profileEmpty');
  const btnNewConnection = document.getElementById('btnNewConnection');
  const tabIdentities = document.getElementById('tabIdentities');
  const panelIdentities = document.getElementById('panelIdentities');
  const panelConnect = document.getElementById('panelConnect');
  const connectTitle = document.getElementById('connectTitle');
  const identityCount = document.getElementById('identityCount');
  const btnSaveProfile = document.getElementById('btnSaveProfile');
  const btnDeleteProfile = document.getElementById('btnDeleteProfile');
  const profileNote = document.getElementById('profileNote');
  const btnDisconnect = document.getElementById('btnDisconnect');
  const statusIndicator = document.getElementById('statusIndicator');
  const statusText = document.getElementById('statusText');
  const terminalContainer = document.getElementById('terminalContainer');

  // Diálogo de verificação da identidade do host
  const hostKeyModal = document.getElementById('hostKeyModal');
  const hostKeyHost = document.getElementById('hostKeyHost');
  const hostKeyType = document.getElementById('hostKeyType');
  const hostKeyFingerprint = document.getElementById('hostKeyFingerprint');
  const btnAcceptHostKey = document.getElementById('btnAcceptHostKey');
  const hostChangedModal = document.getElementById('hostChangedModal');
  const hostChangedHost = document.getElementById('hostChangedHost');
  const hostChangedExpected = document.getElementById('hostChangedExpected');
  const hostChangedReceived = document.getElementById('hostChangedReceived');
  const btnForgetHostKey = document.getElementById('btnForgetHostKey');
  const btnKeepHostKey = document.getElementById('btnKeepHostKey');
  const hostsList = document.getElementById('hostsList');
  const hostsEmpty = document.getElementById('hostsEmpty');
  const btnRejectHostKey = document.getElementById('btnRejectHostKey');

  // Abas e painéis
  const tabTerminal = document.getElementById('tabTerminal');
  const tabOptions = document.getElementById('tabOptions');
  const tabTunnels = document.getElementById('tabTunnels');
  const tabFiles = document.getElementById('tabFiles');
  const panelTerminal = document.getElementById('panelTerminal');
  const panelOptions = document.getElementById('panelOptions');
  const panelTunnels = document.getElementById('panelTunnels');
  const panelFiles = document.getElementById('panelFiles');

  // Inicialização do xterm.js. As opções de aparência chegam do processo
  // principal logo abaixo, em initSettings().
  const term = new Terminal({
    // Hyperlinks (OSC 8) que o servidor imprime. O handler padrão do xterm
    // abriria uma janela do próprio app com window.open(); aqui o clique vai
    // para o processo principal, que só aceita http(s), mostra a URL real
    // numa confirmação nativa e abre no navegador do sistema.
    linkHandler: {
      allowNonHttpProtocols: false,
      activate: (_event, uri) => {
        if (window.terminalAPI && window.terminalAPI.openLink) {
          window.terminalAPI.openLink(uri);
        }
      },
    },
    cursorBlink: true,
    fontFamily: '"Fira Code", "Cascadia Code", Consolas, monospace',
    fontSize: 14,
    theme: {
      background: '#181a1f',
      foreground: '#abb2bf',
      cursor: '#528bff',
      selectionBackground: '#3e4451',
      black: '#1e1f29',
      red: '#ff5555',
      green: '#50fa7b',
      yellow: '#f1fa8c',
      blue: '#bd93f9',
      magenta: '#ff79c6',
      cyan: '#8be9fd',
      white: '#f8f8f2',
    },
  });

  const fitAddon = new FitAddon.FitAddon();
  term.loadAddon(fitAddon);
  term.open(terminalContainer);
  fitAddon.fit();

  // --- Addons opcionais -------------------------------------------------
  //
  // Os três são carregados depois do `term.open()`, porque o WebGL precisa do
  // elemento já no DOM. Cada um entra em try/catch e numa função própria: se
  // um ambiente não tiver GPU, o terminal continua funcionando com o
  // renderizador padrão em vez de a janela abrir em branco.

  let searchAddon = null;

  /**
   * O renderizador por GPU. Ganho grande em saída pesada (`cat` de arquivo
   * grande, `tail -f` movimentado).
   *
   * O detalhe que decide se isso é melhoria ou defeito: o navegador pode
   * descartar o contexto WebGL a qualquer momento (troca de GPU, suspensão,
   * driver reiniciando). Sem tratar `onContextLoss`, o terminal fica em branco
   * e só volta reabrindo o app. Ao perder o contexto, o addon é descartado — o
   * xterm volta sozinho para o renderizador em DOM — e tentamos recriá-lo.
   */
  let webglTentativas = 0;
  function loadWebgl() {
    if (typeof WebglAddon === 'undefined') return;
    if (webglTentativas >= 3) return;  // teto: nunca virar laço de recriação
    webglTentativas++;

    try {
      const addon = new WebglAddon.WebglAddon();
      addon.onContextLoss(() => {
        addon.dispose();
        // Sem o addon o xterm já voltou a desenhar em DOM, então a tela nunca
        // fica em branco enquanto a recriação não acontece.
        setTimeout(loadWebgl, 1000);
      });
      term.loadAddon(addon);
    } catch (err) {
      console.warn('WebGL indisponível, seguindo com o renderizador padrão:', err.message);
    }
  }
  loadWebgl();

  // Unicode 11: sem isso, CJK e emoji têm largura errada e a tela corrompe de
  // verdade, porque o terminal e o programa remoto discordam de quantas
  // colunas cada caractere ocupa.
  try {
    if (typeof Unicode11Addon !== 'undefined') {
      term.loadAddon(new Unicode11Addon.Unicode11Addon());
      term.unicode.activeVersion = '11';
    }
  } catch (err) {
    console.warn('Unicode 11 indisponível:', err.message);
  }

  try {
    if (typeof SearchAddon !== 'undefined') {
      searchAddon = new SearchAddon.SearchAddon();
      term.loadAddon(searchAddon);
    }
  } catch (err) {
    console.warn('Busca indisponível:', err.message);
  }

  // --- Barra de busca ---------------------------------------------------
  const search = {
    bar: document.getElementById('termSearch'),
    input: document.getElementById('termSearchInput'),
    count: document.getElementById('termSearchCount'),
    prev: document.getElementById('termSearchPrev'),
    next: document.getElementById('termSearchNext'),
    caseBtn: document.getElementById('termSearchCase'),
    regexBtn: document.getElementById('termSearchRegex'),
    close: document.getElementById('termSearchClose'),
  };

  // As cores das marcações seguem a paleta do app. `matchOverviewRuler` e
  // `activeMatchColorOverviewRuler` são obrigatórias na tipagem do addon.
  const SEARCH_DECORATIONS = {
    matchBackground: '#4d5566',
    matchOverviewRuler: '#6272a4',
    activeMatchBackground: '#528bff',
    activeMatchColorOverviewRuler: '#528bff',
  };

  function searchOptions(incremental) {
    return {
      regex: search.regexBtn.getAttribute('aria-pressed') === 'true',
      caseSensitive: search.caseBtn.getAttribute('aria-pressed') === 'true',
      incremental: Boolean(incremental),
      decorations: SEARCH_DECORATIONS,
    };
  }

  function runSearch(direction, incremental) {
    if (!searchAddon) return;
    const termo = search.input.value;
    if (!termo) {
      searchAddon.clearDecorations();
      search.count.textContent = '';
      search.input.classList.remove('no-match');
      return;
    }

    let achou = false;
    try {
      achou = direction === 'prev'
        ? searchAddon.findPrevious(termo, searchOptions(incremental))
        : searchAddon.findNext(termo, searchOptions(incremental));
    } catch (err) {
      // Expressão regular inválida enquanto a pessoa ainda digita é normal,
      // não é erro do app: a borda vermelha já comunica isso.
      achou = false;
    }
    search.input.classList.toggle('no-match', !achou);
  }

  if (searchAddon && searchAddon.onDidChangeResults) {
    searchAddon.onDidChangeResults(({ resultIndex, resultCount }) => {
      search.count.textContent = resultCount > 0
        ? `${resultIndex + 1}/${resultCount}`
        : (search.input.value ? 'nenhum' : '');
    });
  }

  function openSearch() {
    search.bar.classList.remove('hidden');
    search.input.focus();
    search.input.select();
    if (search.input.value) runSearch('next', true);
  }

  function closeSearch() {
    search.bar.classList.add('hidden');
    search.input.classList.remove('no-match');
    search.count.textContent = '';
    if (searchAddon) searchAddon.clearDecorations();
    term.focus();
  }

  search.input.addEventListener('input', () => runSearch('next', true));
  search.input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      runSearch(event.shiftKey ? 'prev' : 'next', false);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      closeSearch();
    }
  });
  search.next.addEventListener('click', () => runSearch('next', false));
  search.prev.addEventListener('click', () => runSearch('prev', false));
  search.close.addEventListener('click', closeSearch);
  for (const botao of [search.caseBtn, search.regexBtn]) {
    botao.addEventListener('click', () => {
      botao.setAttribute('aria-pressed', botao.getAttribute('aria-pressed') === 'true' ? 'false' : 'true');
      runSearch('next', true);
      search.input.focus();
    });
  }

  // Mensagem inicial de boas-vindas no terminal
  term.writeln('\x1b[1;36m=== Protótipo de Terminal SSH (Electron + ssh2 + xterm.js) ===\x1b[0m');
  term.writeln('Informe os dados de conexão acima e clique em \x1b[1;32mConectar\x1b[0m.\r\n');

  // --- Rodapé de status -------------------------------------------------
  const statusDims = document.getElementById('statusDims');
  const statusUptime = document.getElementById('statusUptime');
  let uptimeTimer = null;
  let uptimeStart = 0;

  function updateDims() {
    statusDims.textContent = `${term.cols}×${term.rows}`;
  }

  function formatUptime(ms) {
    const total = Math.floor(ms / 1000);
    const h = String(Math.floor(total / 3600)).padStart(2, '0');
    const m = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
    const s = String(total % 60).padStart(2, '0');
    return `${h}:${m}:${s}`;
  }

  function startUptime() {
    if (uptimeTimer) return;
    uptimeStart = Date.now();
    statusUptime.textContent = '00:00:00';
    statusUptime.classList.remove('hidden');
    uptimeTimer = setInterval(() => {
      statusUptime.textContent = formatUptime(Date.now() - uptimeStart);
    }, 1000);
  }

  function stopUptime() {
    if (uptimeTimer) {
      clearInterval(uptimeTimer);
      uptimeTimer = null;
    }
    statusUptime.classList.add('hidden');
  }

  // Redimensionamento sincronizado
  function handleResize() {
    fitAddon.fit();
    updateDims();
    if (window.terminalAPI) {
      window.terminalAPI.resize(term.cols, term.rows);
    }
  }

  updateDims();

  window.addEventListener('resize', handleResize);

  // Envio de entrada de teclado para o PTY remoto via IPC
  term.onData((data) => {
    if (window.terminalAPI) {
      window.terminalAPI.sendData(data);
    }
  });

  // --- Área de transferência -------------------------------------------
  //
  // O xterm.js não implementa copiar e colar: ele entrega a seleção e recebe
  // texto, e o resto é trabalho da aplicação.
  //
  // Ctrl+C e Ctrl+V continuam indo para o servidor, como num terminal de
  // verdade — Ctrl+C interrompe o comando em execução, e é para isso que ela
  // serve. Os atalhos aqui são Ctrl+Shift+C/V, mais Ctrl+Insert e
  // Shift+Insert, que é a convenção antiga e ainda usada.

  function copySelection() {
    const selection = term.getSelection();
    if (!selection || !window.terminalAPI) return false;
    window.terminalAPI.copySelection(selection);
    return true;
  }

  function pasteIntoTerminal() {
    if (!window.terminalAPI) return;
    // Quem lê a área de transferência é o processo principal, que também
    // mostra a confirmação quando o texto executa sozinho. O conteúdo não
    // passa por aqui.
    Promise.resolve(window.terminalAPI.pasteIntoTerminal()).then((res) => {
      // Se a pessoa marcou "não avisar novamente" no diálogo, o checkbox das
      // preferências precisa refletir isso sem precisar reabrir a aba.
      if (res && res.warnDisabled && el && el.warnOnPaste) {
        el.warnOnPaste.checked = false;
        if (settings && settings.behavior) settings.behavior.warnOnPaste = false;
      }
    }).catch(() => {});
  }

  // `attachCustomKeyEventHandler` roda antes de o xterm tratar a tecla, e só
  // quando o terminal tem o foco — que é a razão de o atalho viver aqui e não
  // como acelerador de menu: um acelerador vale para a janela inteira e
  // colaria no PTY mesmo com o foco no campo de senha.
  term.attachCustomKeyEventHandler((event) => {
    if (event.type !== 'keydown') return true;

    const ctrl = event.ctrlKey || event.metaKey;
    const key = event.key;

    if (ctrl && event.shiftKey && (key === 'C' || key === 'c')) {
      // Com seleção, copia. Sem seleção, deixa passar: Ctrl+Shift+C sem nada
      // selecionado não deveria engolir a tecla em silêncio.
      return !copySelection();
    }
    if (ctrl && event.shiftKey && (key === 'V' || key === 'v')) {
      pasteIntoTerminal();
      return false;
    }
    // Ctrl+Shift+F, e não Ctrl+F: no shell, Ctrl+F é `forward-char` do
    // readline, e no tmux faz parte do prefixo. Mesmo critério do Ctrl+C.
    if (ctrl && event.shiftKey && (key === 'F' || key === 'f')) {
      openSearch();
      return false;
    }
    if (ctrl && !event.shiftKey && key === 'Insert') {
      return !copySelection();
    }
    if (event.shiftKey && !ctrl && key === 'Insert') {
      pasteIntoTerminal();
      return false;
    }
    return true;
  });

  // Menu de contexto nativo. A seleção vai junto para que "Copiar" funcione
  // sem um segundo round-trip; "Colar" chama o mesmo caminho do atalho, com a
  // mesma confirmação.
  terminalContainer.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    if (window.terminalAPI && window.terminalAPI.showTerminalMenu) {
      window.terminalAPI.showTerminalMenu(term.getSelection() || '');
    }
  });

  // Estados que têm indicador visual próprio no CSS. Os demais reaproveitam
  // o estado mais próximo para não deixar o indicador sem cor.
  const INDICATOR_STATE = {
    connected: 'connected',
    connecting: 'connecting',
    authenticated: 'connecting',
    'hostkey-ok': 'connecting',
    disconnected: 'disconnected',
    closed: 'disconnected',
    'hostkey-rejected': 'error',
    error: 'error',
  };

  // Atualizador de status visual
  function updateStatus(state, message) {
    statusIndicator.className = 'status-indicator ' + (INDICATOR_STATE[state] || 'disconnected');
    statusText.textContent = message;

    if (state === 'connected') {
      btnConnect.disabled = true;
      btnDisconnect.disabled = false;
      setTunnelsAvailable(true);
      startUptime();
      connectedProfileId = selectedProfileId;
      renderProfiles();
      showTab('terminal');
      term.focus();
    } else if (state === 'disconnected' || state === 'error' || state === 'hostkey-rejected' || state === 'closed') {
      btnConnect.disabled = false;
      btnDisconnect.disabled = true;
      setTunnelsAvailable(false);
      stopUptime();
      connectedProfileId = '';
      renderProfiles();
    } else if (state === 'connecting') {
      btnConnect.disabled = true;
      btnDisconnect.disabled = false;
    }
  }

  // Exibe o diálogo de confirmação e devolve a decisão ao processo principal.
  function openHostKeyPrompt({ hostId, keyType, fingerprint }) {
    hostKeyHost.textContent = hostId;
    hostKeyType.textContent = keyType;
    hostKeyFingerprint.textContent = fingerprint;
    hostKeyModal.classList.remove('hidden');
    btnRejectHostKey.focus();
  }

  function closeHostKeyPrompt(accepted) {
    if (hostKeyModal.classList.contains('hidden')) {
      return;
    }

    hostKeyModal.classList.add('hidden');
    if (window.terminalAPI) {
      window.terminalAPI.respondHostKey(accepted);
    }
  }

  // Esconde o diálogo sem responder — para quando a conexão já foi encerrada
  // por outro caminho e a decisão deixou de ser necessária.
  function hideHostKeyPrompt() {
    hostKeyModal.classList.add('hidden');
  }

  btnAcceptHostKey.addEventListener('click', () => closeHostKeyPrompt(true));
  btnRejectHostKey.addEventListener('click', () => closeHostKeyPrompt(false));

  // Escape fecha o diálogo recusando — o caminho seguro por padrão.
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      closeHostKeyPrompt(false);
    }
  });

  /*
  =========================================================================
    Conexões salvas
  =========================================================================

    Um perfil guarda nome, host, porta e usuário — nunca a senha. Escolher um
    preenche os campos e põe o foco na senha, que é digitada a cada conexão.
  */

  let profiles = [];
  let selectedProfileId = '';

  function showProfileNote(text, kind = 'info') {
    profileNote.textContent = text;
    profileNote.className = `profile-note ${kind === 'warn' ? 'warn' : ''}`.trim();
  }

  function clearProfileNote() {
    profileNote.textContent = '';
    profileNote.className = 'profile-note hidden';
  }

  /** Qual perfil está com sessão aberta, para a bolinha verde do rail. */
  let connectedProfileId = '';

  function renderProfiles() {
    if (!profiles.some((p) => p.id === selectedProfileId)) {
      selectedProfileId = '';
    }

    profileList.replaceChildren();
    profileEmpty.classList.toggle('hidden', profiles.length > 0);

    for (const p of profiles) {
      const item = document.createElement('li');

      const botao = document.createElement('button');
      botao.type = 'button';
      botao.className = 'rail-entry';
      if (p.id === selectedProfileId) botao.classList.add('selected');
      if (p.id === connectedProfileId) botao.classList.add('connected');
      botao.dataset.profileId = p.id;

      const topo = document.createElement('div');
      topo.className = 'rail-entry-top';

      const dot = document.createElement('span');
      dot.className = 'rail-dot';

      const nome = document.createElement('span');
      nome.className = 'rail-entry-name';
      // textContent em tudo: o nome e o host foram digitados pelo usuário,
      // mas passam por aqui de qualquer forma.
      nome.textContent = p.name;

      topo.append(dot, nome);

      const alvo = document.createElement('span');
      alvo.className = 'rail-entry-target';
      alvo.textContent = `${p.username}@${p.host}:${p.port}`;

      botao.append(topo, alvo);
      botao.addEventListener('click', () => selectProfile(p.id));

      item.appendChild(botao);
      profileList.appendChild(item);
    }

    btnDeleteProfile.disabled = !selectedProfileId;
  }

  /**
   * Escolher um perfil preenche os campos e abre o painel de conexão. É o que
   * o `change` do antigo <select> fazia, agora disparado pela lista do rail.
   */
  function selectProfile(id) {
    selectedProfileId = id;
    clearProfileNote();

    const profile = profiles.find((p) => p.id === id);
    if (profile) {
      hostInput.value = profile.host;
      portInput.value = String(profile.port);
      usernameInput.value = profile.username;
      // A senha é o único campo que sobra para digitar; o foco vai para ela.
      passwordInput.value = '';
      connectTitle.textContent = profile.name;
    } else {
      connectTitle.textContent = 'Nova conexão';
    }

    renderProfiles();
    showTab('connect');
    passwordInput.focus();
  }

  async function loadProfiles() {
    if (!window.terminalAPI || !window.terminalAPI.listProfiles) return;

    const res = await window.terminalAPI.listProfiles();
    if (!res.ok) {
      showProfileNote(res.error, 'warn');
      return;
    }
    profiles = res.profiles;
    renderProfiles();
  }

  /** Pede um nome usando o diálogo do app (window.prompt não existe aqui). */
  function askProfileName(valorInicial) {
    const modal = document.getElementById('nameModal');
    const form = document.getElementById('nameForm');
    const input = document.getElementById('nameInput');
    const hint = document.getElementById('nameHint');
    const cancel = document.getElementById('btnNameCancel');

    return new Promise((resolve) => {
      document.getElementById('nameTitle').textContent = 'Nome do perfil';
      hint.textContent = 'Como esta conexão aparece na lista. A senha não é salva.';
      input.value = valorInicial;
      modal.classList.remove('hidden');
      input.focus();
      input.select();

      const close = (resultado) => {
        modal.classList.add('hidden');
        form.removeEventListener('submit', onSubmit);
        cancel.removeEventListener('click', onCancel);
        document.removeEventListener('keydown', onKey);
        resolve(resultado);
      };
      const onSubmit = (event) => {
        event.preventDefault();
        const texto = input.value.trim();
        if (texto) close(texto);
      };
      const onCancel = () => close(null);
      const onKey = (event) => {
        if (event.key === 'Escape') close(null);
      };

      form.addEventListener('submit', onSubmit);
      cancel.addEventListener('click', onCancel);
      document.addEventListener('keydown', onKey);
    });
  }

  btnNewConnection.addEventListener('click', () => {
    selectedProfileId = '';
    clearProfileNote();
    hostInput.value = '';
    portInput.value = '22';
    usernameInput.value = '';
    passwordInput.value = '';
    connectTitle.textContent = 'Nova conexão';
    renderProfiles();
    showTab('connect');
    hostInput.focus();
  });

  btnSaveProfile.addEventListener('click', async () => {
    const host = hostInput.value.trim();
    const username = usernameInput.value.trim();
    if (!host || !username) {
      showProfileNote('Informe ao menos o host e o usuário antes de salvar.', 'warn');
      return;
    }

    const atual = profiles.find((p) => p.id === selectedProfileId);
    const nome = await askProfileName(atual ? atual.name : `${username}@${host}`);
    if (nome === null) return;

    btnSaveProfile.disabled = true;
    try {
      const res = await window.terminalAPI.saveProfile({
        id: atual ? atual.id : undefined,
        name: nome,
        host,
        port: parseInt(portInput.value.trim(), 10) || 22,
        username,
      });

      if (!res.ok) {
        showProfileNote(res.error, 'warn');
        return;
      }

      selectedProfileId = res.profile.id;
      await loadProfiles();
      connectTitle.textContent = res.profile.name;
      showProfileNote(`Perfil "${res.profile.name}" salvo.`);
    } finally {
      btnSaveProfile.disabled = false;
    }
  });

  btnDeleteProfile.addEventListener('click', async () => {
    if (!selectedProfileId) return;

    btnDeleteProfile.disabled = true;
    try {
      const res = await window.terminalAPI.deleteProfile(selectedProfileId);
      if (!res.ok) {
        showProfileNote(res.error, 'warn');
        return;
      }
      selectedProfileId = '';
      await loadProfiles();
      clearProfileNote();
    } finally {
      btnDeleteProfile.disabled = !selectedProfileId;
    }
  });

  loadProfiles();

  // Ações dos botões
  btnConnect.addEventListener('click', () => {
    const host = hostInput.value.trim();
    const port = parseInt(portInput.value.trim(), 10) || 22;
    const username = usernameInput.value.trim();
    const password = passwordInput.value;

    if (!host || !username) {
      showProfileNote('Informe ao menos o host e o usuário para conectar.', 'warn');
      hostInput.focus();
      return;
    }

    updateStatus('connecting', `Conectando a ${host}:${port}...`);
    term.writeln(`\r\n\x1b[33m[Conectando a ${host}:${port} como '${username}']...\x1b[0m`);

    if (!window.terminalAPI) return;

    window.terminalAPI.connect({
      host,
      port,
      username,
      password,
      cols: term.cols,
      rows: term.rows,
    });
  });

  btnDisconnect.addEventListener('click', () => {
    if (window.terminalAPI) {
      window.terminalAPI.disconnect();
    }
  });

  // Conexão com os eventos expostos pela ponte IPC (Preload)
  if (window.terminalAPI) {
    // 1. Dados recebidos do servidor SSH -> escreve no xterm
    window.terminalAPI.onIncomingData((data) => {
      term.write(data);
    });

    // 2. Mudança de status da conexão
    window.terminalAPI.onStatusChange((info) => {
      updateStatus(info.status, info.message);

      if (info.status === 'connected') {
        // A senha já cumpriu o papel. Mantê-la no campo deixaria o texto no
        // DOM durante toda a sessão, ao alcance de qualquer script da página.
        passwordInput.value = '';
        hideHostKeyPrompt();
        term.writeln(`\r\n\x1b[32m[${info.message}]\x1b[0m\r\n`);
      } else if (info.status === 'disconnected') {
        hideHostKeyPrompt();
        term.writeln(`\r\n\x1b[31m[${info.message}]\x1b[0m\r\n`);
      } else if (info.status === 'hostkey-ok') {
        term.writeln(`\x1b[36m[${info.message}]\x1b[0m`);
      } else if (info.status === 'hostkey-rejected') {
        term.writeln(`\r\n\x1b[33m[${info.message}]\x1b[0m\r\n`);
      }
    });

    // 3. Tratamento de erros
    window.terminalAPI.onError((err) => {
      updateStatus('error', `Erro (${err.stage}): ${err.error}`);
      term.writeln(`\r\n\x1b[1;31m[Erro SSH - ${err.stage}]: ${err.error}\x1b[0m\r\n`);
    });

    // 4. Host desconhecido: confirmação antes de enviar credenciais
    window.terminalAPI.onHostKeyPrompt((info) => {
      term.writeln(`\r\n\x1b[33m[Aguardando confirmação da identidade de ${info.hostId}]\x1b[0m`);
      openHostKeyPrompt(info);
    });

    // 5. Chave de um host conhecido mudou: alerta explícito no terminal
    window.terminalAPI.onHostKeyChanged((info) => {
      openHostChanged(info);
      term.writeln('\r\n\x1b[1;41;97m  ATENÇÃO: A IDENTIFICAÇÃO DO HOST REMOTO MUDOU  \x1b[0m');
      term.writeln('\x1b[1;31mIsso pode indicar um ataque man-in-the-middle.\x1b[0m');
      term.writeln(`\x1b[31mHost:      \x1b[0m${info.hostId}`);
      term.writeln(`\x1b[31mEsperado:  \x1b[0m${info.expected}`);
      term.writeln(`\x1b[31mRecebido:  \x1b[0m${info.received}`);
      term.writeln(
        '\x1b[33mSe a chave do servidor mudou por um motivo legítimo, remova a ' +
          'identidade registrada antes de reconectar.\x1b[0m\r\n'
      );
    });
  }

  /* 
  =========================================================================
    Abas
  ========================================================================= 
  */

  let previewTerm = null;
  let previewFit = null;

  /*
  =========================================================================
    Identidades de host
  =========================================================================

    O alerta de chave trocada manda remover a identidade registrada. Sem este
    modal, não havia como: o `forgetHost` existia na ponte desde o início e
    nenhum botão o chamava.
  */

  /** Identidade cuja remoção está sendo oferecida no modal. */
  let hostChangedId = null;

  function openHostChanged(info) {
    hostChangedId = info.hostId;
    hostChangedHost.textContent = info.hostId;
    hostChangedExpected.textContent = info.expected;
    hostChangedReceived.textContent = info.received;
    hostChangedModal.classList.remove('hidden');
    // O foco vai para "Manter": remover é a ação destrutiva, e um Enter
    // distraído não deveria apagar a identidade que protege a conexão.
    btnKeepHostKey.focus();
  }

  function closeHostChanged() {
    hostChangedModal.classList.add('hidden');
    hostChangedId = null;
  }

  btnKeepHostKey.addEventListener('click', closeHostChanged);

  btnForgetHostKey.addEventListener('click', async () => {
    if (!hostChangedId || !window.terminalAPI) {
      return;
    }
    const alvo = hostChangedId;
    btnForgetHostKey.disabled = true;
    try {
      const res = await window.terminalAPI.forgetHostId(alvo);
      if (!res.ok) {
        term.writeln(`\r\n\x1b[31m[Não foi possível remover a identidade: ${res.error}]\x1b[0m`);
        return;
      }
      term.writeln(
        `\r\n\x1b[33m[Identidade de ${alvo} removida. A próxima conexão vai pedir ` +
          'confirmação da chave nova.]\x1b[0m\r\n'
      );
      closeHostChanged();
      loadKnownHosts();
    } finally {
      btnForgetHostKey.disabled = false;
    }
  });

  function formatDate(iso) {
    if (typeof iso !== 'string') return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
  }

  async function loadKnownHosts() {
    if (!window.terminalAPI || !window.terminalAPI.knownHosts) return;

    const res = await window.terminalAPI.knownHosts();
    if (!res.ok) return;

    hostsList.replaceChildren();
    hostsEmpty.classList.toggle('hidden', res.hosts.length > 0);
    identityCount.textContent = String(res.hosts.length);
    identityCount.classList.toggle('hidden', res.hosts.length === 0);

    const ordenados = [...res.hosts].sort((a, b) => a.hostId.localeCompare(b.hostId));
    for (const host of ordenados) {
      // Uma entrada em conflito não confere com chave nenhuma e recusa a
      // conexão; removê-la é a única saída, então ela aparece destacada.
      const conflito = typeof host.fingerprint === 'string' && host.fingerprint.startsWith('CONFLITO');

      const item = document.createElement('li');
      item.className = `host-item${conflito ? ' conflict' : ''}`;

      const id = document.createElement('div');
      id.className = 'host-id';
      // textContent em tudo: hostId e algoritmo passaram por normalização e
      // filtro no processo principal, mas a impressão digital vem do servidor.
      id.textContent = host.hostId;

      const meta = document.createElement('div');
      meta.className = 'host-meta';
      const quando = formatDate(host.addedAt);
      meta.textContent = `${host.keyType} · ${host.fingerprint}${quando ? ` · aceita em ${quando}` : ''}`;

      const info = document.createElement('div');
      info.className = 'host-info';
      info.append(id, meta);

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn danger';
      btn.textContent = 'Esquecer';
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        const res2 = await window.terminalAPI.forgetHostId(host.hostId);
        if (!res2.ok) {
          btn.disabled = false;
          return;
        }
        loadKnownHosts();
      });

      item.append(info, btn);
      hostsList.appendChild(item);
    }
  }

  const TABS = {
    terminal: [tabTerminal, panelTerminal],
    tunnels: [tabTunnels, panelTunnels],
    files: [tabFiles, panelFiles],
    // Estes três não vivem na barra de abas: conexão é o botão do rail,
    // identidades e preferências são os itens do rodapé do rail. O mecanismo
    // de troca é o mesmo.
    connect: [btnNewConnection, panelConnect],
    identities: [tabIdentities, panelIdentities],
    options: [tabOptions, panelOptions],
  };

  function showTab(which) {
    for (const [name, [tab, panel]] of Object.entries(TABS)) {
      const active = name === which;
      panel.classList.toggle('hidden', !active);
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', String(active));
    }

    if (which === 'terminal') {
      // O xterm mede errado enquanto está em um container oculto, então o
      // refit acontece ao voltar para a aba, não ao sair dela.
      handleResize();
      term.focus();
    } else if (which === 'options') {
      ensurePreview();
    } else if (which === 'identities') {
      loadKnownHosts();
    } else if (which === 'files') {
      // sftp-panel.js carrega as pastas na primeira visita.
      panelFiles.dispatchEvent(new Event('panel-shown'));
    }
  }

  tabTerminal.addEventListener('click', () => showTab('terminal'));
  tabTunnels.addEventListener('click', () => showTab('tunnels'));
  tabFiles.addEventListener('click', () => showTab('files'));
  tabOptions.addEventListener('click', () => showTab('options'));
  tabIdentities.addEventListener('click', () => showTab('identities'));

  /*
  =========================================================================
    Túneis (port forwarding local)
  =========================================================================

    A interface só coleta três valores e mostra o estado. Validação, endereço
    de escuta e ciclo de vida ficam no processo principal: o que chega daqui é
    tratado como entrada não confiável.
  */

  const tunnelEl = {
    form: document.getElementById('tunnelForm'),
    localPort: document.getElementById('tunnelLocalPort'),
    remoteHost: document.getElementById('tunnelRemoteHost'),
    remotePort: document.getElementById('tunnelRemotePort'),
    btnStart: document.getElementById('btnStartTunnel'),
    message: document.getElementById('tunnelMessage'),
    list: document.getElementById('tunnelList'),
    empty: document.getElementById('tunnelEmpty'),
    badge: document.getElementById('tunnelBadge'),
  };

  /** Estado conhecido de cada túnel, por id. */
  const tunnels = new Map();
  let tunnelsAvailable = false;

  function formatBytes(n) {
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
    if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MiB`;
    return `${(n / 1024 / 1024 / 1024).toFixed(2)} GiB`;
  }

  function showTunnelMessage(text, kind = 'error') {
    tunnelEl.message.textContent = text;
    tunnelEl.message.className = `tunnel-message ${kind}`;
  }

  function clearTunnelMessage() {
    tunnelEl.message.textContent = '';
    tunnelEl.message.className = 'tunnel-message hidden';
  }

  /** Habilita o formulário só com sessão ativa; ao cair, a lista esvazia. */
  function setTunnelsAvailable(available) {
    tunnelsAvailable = available;
    for (const input of [tunnelEl.localPort, tunnelEl.remoteHost, tunnelEl.remotePort, tunnelEl.btnStart]) {
      input.disabled = !available;
    }
    if (available) {
      clearTunnelMessage();
    } else {
      // O processo principal fecha os túneis junto com a sessão; a lista
      // local acompanha mesmo que algum evento de fechamento se perca.
      tunnels.clear();
      renderTunnels();
      showTunnelMessage('Conecte-se a um servidor para abrir túneis.', 'info');
    }
  }

  function renderTunnels() {
    tunnelEl.list.replaceChildren();
    tunnelEl.empty.classList.toggle('hidden', tunnels.size > 0);

    // Distintivo na aba: quantos túneis estão abertos, visível de qualquer aba.
    tunnelEl.badge.textContent = String(tunnels.size);
    tunnelEl.badge.classList.toggle('hidden', tunnels.size === 0);

    for (const t of tunnels.values()) {
      const item = document.createElement('li');
      item.className = 'tunnel-item';

      const route = document.createElement('div');
      route.className = 'tunnel-route';
      // textContent em tudo: o host veio de um campo digitado.
      const local = document.createElement('span');
      local.className = 'tunnel-endpoint';
      local.textContent = `${t.bindAddress}:${t.localPort}`;
      const arrow = document.createElement('span');
      arrow.className = 'tunnel-arrow';
      arrow.textContent = '→';
      const remote = document.createElement('span');
      remote.className = 'tunnel-endpoint';
      remote.textContent = `${t.remoteHost}:${t.remotePort}`;
      route.append(local, arrow, remote);

      const stats = document.createElement('div');
      stats.className = 'tunnel-stats';
      stats.textContent =
        `${t.activeConnections} ativa(s) · ${t.totalConnections} no total · ` +
        `↑ ${formatBytes(t.bytesOut)} · ↓ ${formatBytes(t.bytesIn)}`;

      const info = document.createElement('div');
      info.className = 'tunnel-info';
      info.append(route, stats);

      if (t.lastError) {
        const err = document.createElement('div');
        err.className = 'tunnel-error';
        err.textContent = t.lastError;
        info.appendChild(err);
      }

      const btnStop = document.createElement('button');
      btnStop.type = 'button';
      btnStop.className = 'btn danger';
      btnStop.textContent = 'Fechar';
      btnStop.addEventListener('click', async () => {
        btnStop.disabled = true;
        await window.terminalAPI.stopTunnel(t.id);
      });

      item.append(info, btnStop);
      tunnelEl.list.appendChild(item);
    }
  }

  tunnelEl.form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!tunnelsAvailable || !window.terminalAPI) {
      return;
    }

    clearTunnelMessage();
    tunnelEl.btnStart.disabled = true;

    try {
      const res = await window.terminalAPI.startTunnel({
        localPort: tunnelEl.localPort.value,
        remoteHost: tunnelEl.remoteHost.value,
        remotePort: tunnelEl.remotePort.value,
      });

      if (!res.ok) {
        showTunnelMessage(res.error);
        return;
      }

      // Sugere a próxima porta livre para quem abrir vários túneis seguidos.
      const next = Number(tunnelEl.localPort.value) + 1;
      if (next <= 65535) {
        tunnelEl.localPort.value = String(next);
      }
    } finally {
      tunnelEl.btnStart.disabled = !tunnelsAvailable;
    }
  });

  // Abertura e fechamento de túneis NÃO são escritos no terminal: com uma
  // sessão ativa, texto local no meio da saída remota corromperia a tela de
  // programas como vim ou htop. O distintivo na aba cumpre esse papel.
  if (window.terminalAPI && window.terminalAPI.onTunnelOpened) {
    window.terminalAPI.onTunnelOpened((t) => {
      tunnels.set(t.id, t);
      renderTunnels();
    });

    window.terminalAPI.onTunnelUpdate((t) => {
      if (tunnels.has(t.id)) {
        tunnels.set(t.id, t);
        renderTunnels();
      }
    });

    window.terminalAPI.onTunnelError(({ id, message }) => {
      const t = tunnels.get(id);
      if (t) {
        t.lastError = message;
        renderTunnels();
      }
    });

    window.terminalAPI.onTunnelClosed(({ id }) => {
      const t = tunnels.get(id);
      if (t) {
        tunnels.delete(id);
        renderTunnels();
      }
    });
  }

  setTunnelsAvailable(false);

  // A aba Arquivos (SFTP) vive em sftp-panel.js: painel duplo, filas e log.

  /* 
  =========================================================================
  Preferências
  ========================================================================= 
  */

  // Famílias oferecidas. Os valores precisam passar pela validação do
  // settings-store, que aceita apenas caracteres de nome de fonte.
  const FONT_FAMILIES = [
    ['Fira Code', '"Fira Code", "Cascadia Code", Consolas, monospace'],
    ['Cascadia Mono', '"Cascadia Mono", Consolas, monospace'],
    ['JetBrains Mono', '"JetBrains Mono", Consolas, monospace'],
    ['Consolas', 'Consolas, monospace'],
    ['Courier New', '"Courier New", monospace'],
    ['Padrão do sistema', 'monospace'],
  ];

  const FONT_WEIGHTS = ['normal', '300', '400', '500', '600', 'bold', '800'];
  const CURSOR_STYLES = [['Bloco', 'block'], ['Sublinhado', 'underline'], ['Barra', 'bar']];
  const INACTIVE_STYLES = [
    ['Contorno', 'outline'], ['Bloco', 'block'], ['Barra', 'bar'],
    ['Sublinhado', 'underline'], ['Nenhum', 'none'],
  ];

  // Rótulos das cores do tema. A ordem define a grade.
  const COLOR_LABELS = {
    background: 'Fundo', foreground: 'Texto', cursor: 'Cursor',
    cursorAccent: 'Contraste do cursor', selectionBackground: 'Seleção',
    black: 'Preto', red: 'Vermelho', green: 'Verde', yellow: 'Amarelo',
    blue: 'Azul', magenta: 'Magenta', cyan: 'Ciano', white: 'Branco',
    brightBlack: 'Preto claro', brightRed: 'Vermelho claro',
    brightGreen: 'Verde claro', brightYellow: 'Amarelo claro',
    brightBlue: 'Azul claro', brightMagenta: 'Magenta claro',
    brightCyan: 'Ciano claro', brightWhite: 'Branco claro',
  };

  // Barra de amostra das paletas: cores representativas, não todas as 21.
  const SWATCH_KEYS = ['background', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'foreground'];

  const el = {
    presetGrid: document.getElementById('presetGrid'),
    colorGrid: document.getElementById('colorGrid'),
    fontFamily: document.getElementById('fontFamily'),
    fontSize: document.getElementById('fontSize'),
    fontWeight: document.getElementById('fontWeight'),
    fontWeightBold: document.getElementById('fontWeightBold'),
    lineHeight: document.getElementById('lineHeight'),
    letterSpacing: document.getElementById('letterSpacing'),
    cursorStyle: document.getElementById('cursorStyle'),
    cursorInactiveStyle: document.getElementById('cursorInactiveStyle'),
    cursorWidth: document.getElementById('cursorWidth'),
    cursorBlink: document.getElementById('cursorBlink'),
    scrollback: document.getElementById('scrollback'),
    tabStopWidth: document.getElementById('tabStopWidth'),
    scrollSensitivity: document.getElementById('scrollSensitivity'),
    minimumContrastRatio: document.getElementById('minimumContrastRatio'),
    rightClickSelectsWord: document.getElementById('rightClickSelectsWord'),
    warnOnPaste: document.getElementById('warnOnPaste'),
    drawBoldTextInBrightColors: document.getElementById('drawBoldTextInBrightColors'),
    btnReset: document.getElementById('btnResetOptions'),
    saved: document.getElementById('optSaved'),
    previewContainer: document.getElementById('previewContainer'),
  };

  let settings = null;
  let presets = {};

  function fillSelect(select, pairs) {
    select.replaceChildren();
    for (const entry of pairs) {
      const [label, value] = Array.isArray(entry) ? entry : [entry, entry];
      const opt = document.createElement('option');
      opt.value = value;
      opt.textContent = label;
      select.appendChild(opt);
    }
  }

  /** Aplica as opções a um terminal. O tema vai inteiro: o xterm substitui. */
  function applyToTerminal(target, xterm) {
    for (const [key, value] of Object.entries(xterm)) {
      try {
        target.options[key] = value;
      } catch (err) {
        console.warn(`Opção ignorada pelo xterm: ${key}`, err.message);
      }
    }
  }

  /**
   * Aplica ao terminal principal e à pré-visualização.
   *
   * O refit depois é obrigatório: mudar fonte, altura de linha ou espaçamento
   * altera quantas colunas e linhas cabem, e o PTY remoto precisa saber disso
   * ou programas de tela cheia continuam desenhando nas dimensões antigas.
   */
  function applyEverywhere(xterm) {
    applyToTerminal(term, xterm);

    if (!panelTerminal.classList.contains('hidden')) {
      handleResize();
    }

    if (previewTerm) {
      applyToTerminal(previewTerm, xterm);
      try {
        previewFit.fit();
      } catch (_) {}
    }
  }

  let saveTimer = null;
  let savedTimer = null;

  function flashSaved() {
    el.saved.textContent = 'Salvo';
    el.saved.classList.add('visible');
    clearTimeout(savedTimer);
    savedTimer = setTimeout(() => el.saved.classList.remove('visible'), 1400);
  }

  /**
   * Aplica na hora e persiste com atraso. A gravação é adiada porque um
   * controle de arrastar dispara dezenas de eventos por segundo, e cada um
   * seria uma escrita em disco.
   */
  function commit() {
    applyEverywhere(toXtermLocal(settings));

    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      if (!window.terminalAPI) {
        return;
      }
      try {
        const res = await window.terminalAPI.saveSettings(settings);
        // O processo principal normaliza: adota-se o que ele devolveu, não o
        // que foi enviado, para que a interface mostre o que está em disco.
        settings = res.settings;
        applyEverywhere(res.xterm);
        renderForm();
        flashSaved();
      } catch (err) {
        console.warn('Falha ao salvar preferências:', err.message);
      }
    }, 250);
  }

  /**
   * Espelho local de toXtermOptions, para aplicar antes do ida e volta ao
   * processo principal. A validação continua sendo a de lá, que é a que vale.
   */
  function toXtermLocal(s) {
    return {
      fontFamily: s.font.family,
      fontSize: s.font.size,
      fontWeight: s.font.weight,
      fontWeightBold: s.font.weightBold,
      lineHeight: s.font.lineHeight,
      letterSpacing: s.font.letterSpacing,
      cursorStyle: s.cursor.style,
      cursorBlink: s.cursor.blink,
      cursorInactiveStyle: s.cursor.inactiveStyle,
      cursorWidth: s.cursor.width,
      scrollback: s.behavior.scrollback,
      tabStopWidth: s.behavior.tabStopWidth,
      scrollSensitivity: s.behavior.scrollSensitivity,
      rightClickSelectsWord: s.behavior.rightClickSelectsWord,
      drawBoldTextInBrightColors: s.behavior.drawBoldTextInBrightColors,
      minimumContrastRatio: s.behavior.minimumContrastRatio,
      theme: { ...s.theme },
    };
  }

  function renderPresets() {
    el.presetGrid.replaceChildren();

    for (const [name, palette] of Object.entries(presets)) {
      const btn = document.createElement('button');
      btn.className = 'swatch' + (settings.themeName === name ? ' active' : '');
      btn.type = 'button';

      const label = document.createElement('span');
      label.className = 'swatch-name';
      label.textContent = name;
      btn.appendChild(label);

      const bar = document.createElement('span');
      bar.className = 'swatch-colors';
      for (const key of SWATCH_KEYS) {
        const cell = document.createElement('span');
        cell.style.backgroundColor = palette[key];
        bar.appendChild(cell);
      }
      btn.appendChild(bar);

      btn.addEventListener('click', () => {
        settings.themeName = name;
        settings.theme = { ...palette };
        commit();
      });

      el.presetGrid.appendChild(btn);
    }
  }

  function renderColors() {
    el.colorGrid.replaceChildren();

    for (const [key, label] of Object.entries(COLOR_LABELS)) {
      const item = document.createElement('label');
      item.className = 'color-item';

      const input = document.createElement('input');
      input.type = 'color';
      // <input type="color"> só aceita #rrggbb; valores com alfa ou de três
      // dígitos precisam ser expandidos para a exibição.
      input.value = toSixDigitHex(settings.theme[key]);

      const text = document.createElement('span');
      text.textContent = label;

      input.addEventListener('input', () => {
        settings.theme[key] = input.value;
        // Editar uma cor isolada deixa de ser um preset.
        settings.themeName = 'Personalizado';
        commit();
      });

      item.append(input, text);
      el.colorGrid.appendChild(item);
    }
  }

  function toSixDigitHex(value) {
    if (typeof value !== 'string') {
      return '#000000';
    }
    const hex = value.replace('#', '');
    if (hex.length === 3) {
      return '#' + hex.split('').map((c) => c + c).join('');
    }
    return '#' + hex.slice(0, 6).padEnd(6, '0');
  }

  /** Reflete o estado atual nos controles, sem disparar eventos. */
  function renderForm() {
    el.fontFamily.value = settings.font.family;
    el.fontSize.value = settings.font.size;
    el.fontWeight.value = settings.font.weight;
    el.fontWeightBold.value = settings.font.weightBold;
    el.lineHeight.value = settings.font.lineHeight;
    el.letterSpacing.value = settings.font.letterSpacing;

    el.cursorInactiveStyle.value = settings.cursor.inactiveStyle;
    el.cursorWidth.value = settings.cursor.width;
    el.cursorBlink.checked = settings.cursor.blink;

    el.scrollback.value = settings.behavior.scrollback;
    el.tabStopWidth.value = settings.behavior.tabStopWidth;
    el.scrollSensitivity.value = settings.behavior.scrollSensitivity;
    el.minimumContrastRatio.value = settings.behavior.minimumContrastRatio;
    el.rightClickSelectsWord.checked = settings.behavior.rightClickSelectsWord;
    el.warnOnPaste.checked = settings.behavior.warnOnPaste !== false;
    el.drawBoldTextInBrightColors.checked = settings.behavior.drawBoldTextInBrightColors;

    document.getElementById('fontSizeOut').value = `${settings.font.size}px`;
    document.getElementById('lineHeightOut').value = settings.font.lineHeight.toFixed(2);
    document.getElementById('letterSpacingOut').value = `${settings.font.letterSpacing}px`;
    document.getElementById('cursorWidthOut').value = `${settings.cursor.width}px`;
    document.getElementById('scrollSensitivityOut').value = settings.behavior.scrollSensitivity.toFixed(1);
    document.getElementById('minimumContrastRatioOut').value = settings.behavior.minimumContrastRatio.toFixed(1);

    for (const btn of el.cursorStyle.querySelectorAll('button')) {
      btn.classList.toggle('active', btn.dataset.value === settings.cursor.style);
    }

    for (const sw of el.presetGrid.querySelectorAll('.swatch')) {
      const name = sw.querySelector('.swatch-name').textContent;
      sw.classList.toggle('active', name === settings.themeName);
    }

    for (const input of el.colorGrid.querySelectorAll('input[type="color"]')) {
      const label = input.parentElement.querySelector('span').textContent;
      const key = Object.keys(COLOR_LABELS).find((k) => COLOR_LABELS[k] === label);
      if (key) {
        input.value = toSixDigitHex(settings.theme[key]);
      }
    }
  }

  function bindControls() {
    fillSelect(el.fontFamily, FONT_FAMILIES);
    fillSelect(el.fontWeight, FONT_WEIGHTS);
    fillSelect(el.fontWeightBold, FONT_WEIGHTS);
    fillSelect(el.cursorInactiveStyle, INACTIVE_STYLES);

    // Controle segmentado do estilo do cursor
    el.cursorStyle.replaceChildren();
    for (const [label, value] of CURSOR_STYLES) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = label;
      btn.dataset.value = value;
      btn.addEventListener('click', () => {
        settings.cursor.style = value;
        renderForm();
        commit();
      });
      el.cursorStyle.appendChild(btn);
    }

    // Mapeia cada controle ao caminho que ele altera nas preferências.
    const bindings = [
      [el.fontFamily, 'change', (v) => { settings.font.family = v; }],
      [el.fontSize, 'input', (v) => { settings.font.size = Number(v); }],
      [el.fontWeight, 'change', (v) => { settings.font.weight = v; }],
      [el.fontWeightBold, 'change', (v) => { settings.font.weightBold = v; }],
      [el.lineHeight, 'input', (v) => { settings.font.lineHeight = Number(v); }],
      [el.letterSpacing, 'input', (v) => { settings.font.letterSpacing = Number(v); }],
      [el.cursorInactiveStyle, 'change', (v) => { settings.cursor.inactiveStyle = v; }],
      [el.cursorWidth, 'input', (v) => { settings.cursor.width = Number(v); }],
      [el.scrollback, 'input', (v) => { settings.behavior.scrollback = Number(v); }],
      [el.tabStopWidth, 'input', (v) => { settings.behavior.tabStopWidth = Number(v); }],
      [el.scrollSensitivity, 'input', (v) => { settings.behavior.scrollSensitivity = Number(v); }],
      [el.minimumContrastRatio, 'input', (v) => { settings.behavior.minimumContrastRatio = Number(v); }],
    ];

    for (const [node, evt, setter] of bindings) {
      node.addEventListener(evt, () => {
        setter(node.value);
        renderForm();
        commit();
      });
    }

    const switches = [
      [el.cursorBlink, (v) => { settings.cursor.blink = v; }],
      [el.rightClickSelectsWord, (v) => { settings.behavior.rightClickSelectsWord = v; }],
      [el.warnOnPaste, (v) => { settings.behavior.warnOnPaste = v; }],
      [el.drawBoldTextInBrightColors, (v) => { settings.behavior.drawBoldTextInBrightColors = v; }],
    ];

    for (const [node, setter] of switches) {
      node.addEventListener('change', () => {
        setter(node.checked);
        commit();
      });
    }

    el.btnReset.addEventListener('click', async () => {
      if (!window.terminalAPI) {
        return;
      }
      const res = await window.terminalAPI.resetSettings();
      settings = res.settings;
      applyEverywhere(res.xterm);
      renderPresets();
      renderColors();
      renderForm();
      flashSaved();
    });
  }

  /**
   * Cria a pré-visualização na primeira vez que a aba é aberta. Criar antes
   * disso mediria o container oculto e sairia com dimensões erradas.
   */
  function ensurePreview() {
    if (previewTerm) {
      previewFit.fit();
      return;
    }

    previewTerm = new Terminal({ disableStdin: true, cursorBlink: true, scrollback: 0 });
    previewFit = new FitAddon.FitAddon();
    previewTerm.loadAddon(previewFit);
    previewTerm.open(el.previewContainer);

    applyToTerminal(previewTerm, toXtermLocal(settings));
    previewFit.fit();

    // Amostra com as 16 cores ANSI e saída típica de terminal.
    const linha = (base) => Array.from({ length: 8 }, (_, i) => `\x1b[${base + i}m  `).join('') + '\x1b[0m';
    previewTerm.writeln('\x1b[1;32malfred@servidor\x1b[0m:\x1b[1;34m~/projetos\x1b[0m$ ls -la');
    previewTerm.writeln('drwxr-xr-x  4 alfred  staff   \x1b[1;34msrc\x1b[0m');
    previewTerm.writeln('-rw-r--r--  1 alfred  staff   \x1b[33mREADME.md\x1b[0m');
    previewTerm.writeln('');
    previewTerm.writeln(linha(40));
    previewTerm.writeln(linha(100));
    previewTerm.write('\x1b[1;32malfred@servidor\x1b[0m:\x1b[1;34m~/projetos\x1b[0m$ ');
  }

  /** Carrega as preferências e as aplica antes de a interface ficar utilizável. */
  /**
   * Zoom do terminal: mexe na mesma preferência de tamanho de fonte que o
   * painel Options, então o valor persiste e a pré-visualização acompanha.
   *
   * `delta` 0 volta ao padrão. Os limites são os mesmos que o settings-store
   * valida (6 a 48), para o valor não ser silenciosamente corrigido depois.
   */
  function zoomTerminal(delta) {
    if (!settings) return;

    const atual = settings.font.size;
    const novo = delta === 0 ? 14 : Math.min(48, Math.max(6, atual + delta));
    if (novo === atual) return;

    settings.font.size = novo;
    commit();
    renderForm();
  }

  if (window.terminalAPI && window.terminalAPI.onMenuZoom) {
    window.terminalAPI.onMenuZoom((delta) => zoomTerminal(Number(delta) || 0));
    window.terminalAPI.onMenuConnect(() => {
      if (!btnConnect.disabled) btnConnect.click();
    });
    window.terminalAPI.onMenuDisconnect(() => {
      if (!btnDisconnect.disabled) btnDisconnect.click();
    });
    window.terminalAPI.onMenuOptions(() => showTab('options'));
    window.terminalAPI.onMenuCopy(() => copySelection());
    window.terminalAPI.onMenuPaste(() => pasteIntoTerminal());
    window.terminalAPI.onMenuSelectAll(() => {
      showTab('terminal');
      term.selectAll();
      term.focus();
    });
    window.terminalAPI.onMenuClear(() => {
      showTab('terminal');
      term.clear();
      term.focus();
    });
  }

  async function initSettings() {
    if (!window.terminalAPI || !window.terminalAPI.getSettings) {
      return;
    }

    try {
      const res = await window.terminalAPI.getSettings();
      settings = res.settings;
      presets = res.presets || {};

      bindControls();
      renderPresets();
      renderColors();
      renderForm();
      applyEverywhere(res.xterm);
    } catch (err) {
      console.warn('Falha ao carregar preferências:', err.message);
    }
  }

  initSettings();
});
