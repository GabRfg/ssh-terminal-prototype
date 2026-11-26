/**
 * sftp-panel.js - Aba "Arquivos": painel duplo (local | remoto), filas de
 * upload e download e log, no estilo de clientes como o Bitvise.
 *
 * Esta camada só mostra e pede. Tudo o que decide segurança fica no processo
 * principal:
 *   - o painel local só enxerga pastas que o usuário autorizou num diálogo
 *     nativo ("Abrir pasta..."); qualquer outro caminho é recusado lá;
 *   - nomes vindos do servidor chegam marcados (unsafe) e com displayName,
 *     em que caracteres de controle e de direção aparecem como ⟨U+202E⟩;
 *     a fila recusa gravá-los, mesmo que a interface peça;
 *   - apagar pede confirmação nativa; no lado local, vai para a Lixeira.
 *
 * Texto vindo de fora (nomes, mensagens) entra no DOM só por textContent.
 */
(() => {
  document.addEventListener('DOMContentLoaded', () => {
    const api = window.terminalAPI;
    if (!api || !api.localList) return;

    const $ = (id) => document.getElementById(id);

    // ------------------------------------------------------------ utilidades

    const numberFmt = new Intl.NumberFormat('pt-BR');

    function formatBytes(n) {
      if (!Number.isFinite(n)) return '';
      if (n < 1024) return `${n} B`;
      if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KiB`;
      if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MiB`;
      return `${(n / 1024 ** 3).toFixed(2)} GiB`;
    }

    function formatDate(ms) {
      if (!ms) return '';
      const d = new Date(ms);
      const p = (v) => String(v).padStart(2, '0');
      return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
    }

    function formatTime(ms) {
      const d = new Date(ms);
      const p = (v) => String(v).padStart(2, '0');
      return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    }

    function formatDuration(s) {
      if (!Number.isFinite(s) || s < 0) return '';
      if (s < 60) return `${Math.ceil(s)} s`;
      const m = Math.floor(s / 60);
      return m < 60 ? `${m} min ${Math.ceil(s % 60)} s` : `${Math.floor(m / 60)} h ${m % 60} min`;
    }

    /** rwxr-xr-x a partir do modo POSIX. */
    function modeString(mode, type) {
      const t = type === 'dir' ? 'd' : type === 'link' ? 'l' : '-';
      const bits = 'rwxrwxrwx';
      let out = '';
      for (let i = 0; i < 9; i++) out += mode & (1 << (8 - i)) ? bits[i] : '-';
      return t + out;
    }

    const TYPE_LABELS = {
      pdf: 'Arquivo PDF', txt: 'Documento de texto', md: 'Markdown', log: 'Arquivo de log',
      sh: 'Script do Shell', bash: 'Script do Shell', ps1: 'Script do PowerShell', bat: 'Script em lote',
      cmd: 'Script em lote', py: 'Script Python', js: 'JavaScript', ts: 'TypeScript', json: 'JSON',
      yml: 'YAML', yaml: 'YAML', xml: 'XML', html: 'Documento HTML', htm: 'Documento HTML', css: 'CSS',
      sql: 'Script SQL', csv: 'Planilha CSV', xlsx: 'Planilha do Excel', xls: 'Planilha do Excel',
      docx: 'Documento do Word', doc: 'Documento do Word', pptx: 'Apresentação', zip: 'Arquivo ZIP',
      gz: 'Arquivo GZ', tgz: 'Arquivo TGZ', tar: 'Arquivo TAR', '7z': 'Arquivo 7Z', rar: 'Arquivo RAR',
      png: 'Imagem PNG', jpg: 'Imagem JPEG', jpeg: 'Imagem JPEG', gif: 'Imagem GIF', svg: 'Imagem SVG',
      conf: 'Configuração', cfg: 'Configuração', ini: 'Configuração', env: 'Configuração', pac: 'Arquivo PAC',
      pl: 'Script Perl', rb: 'Script Ruby', go: 'Código Go', java: 'Código Java', c: 'Código C',
      exe: 'Aplicativo', msi: 'Instalador', dll: 'Biblioteca', iso: 'Imagem de disco', pem: 'Certificado',
      crt: 'Certificado', key: 'Chave', pub: 'Chave pública',
    };

    function typeLabel(entry) {
      if (entry.type === 'dir') return entry.symlink ? 'Link para pasta' : 'Pasta de arquivos';
      if (entry.type === 'link') return 'Link';
      if (entry.type === 'other') return entry.symlink ? 'Link quebrado' : 'Especial';
      const dot = entry.name.lastIndexOf('.');
      if (dot <= 0 || dot === entry.name.length - 1) return 'Arquivo';
      const ext = entry.name.slice(dot + 1).toLowerCase();
      return TYPE_LABELS[ext] || (ext.length <= 6 ? `Arquivo ${ext.toUpperCase()}` : 'Arquivo');
    }

    /** Filtro estilo Bitvise: `*.log`, `relat?rio`. Sem curinga, busca o texto. */
    function matchesFilter(name, filter) {
      const f = String(filter || '').trim().toLowerCase();
      if (!f) return true;
      const n = String(name).toLowerCase();
      if (!/[*?]/.test(f)) return n.includes(f);
      const re = f.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
      return new RegExp(`^${re}$`).test(n);
    }

    // Ícones em SVG montados no DOM (sem arquivo externo e sem innerHTML).
    const ICON_PATHS = {
      back: 'M15 18l-6-6 6-6',
      forward: 'M9 18l6-6-6-6',
      up: 'M12 19V5M5 12l7-7 7 7',
      stop: 'M7 7h10v10H7z',
      refresh: 'M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6',
      home: 'M3 11l9-7 9 7M5 10v10h14V10',
      newFolder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM12 11v6M9 14h6',
      upload: 'M12 16V4M7 9l5-5 5 5M4 20h16',
      download: 'M12 4v12M7 11l5 5 5-5M4 20h16',
      folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
      file: 'M6 3h8l5 5v12a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM14 3v5h5',
      link: 'M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1',
      warn: 'M12 3l10 18H2zM12 10v5M12 18v.5',
      lock: 'M6 11h12v9H6zM8 11V8a4 4 0 0 1 8 0v3',
      menu: 'M6 9l6 6 6-6',
      browse: 'M3 12h18M12 3v18',
      log: 'M5 5h14M5 10h14M5 15h10M5 20h7',
      x: 'M6 6l12 12M18 6L6 18',
    };

    function icon(name, cls = '') {
      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('class', `ic ic-${name} ${cls}`.trim());
      svg.setAttribute('aria-hidden', 'true');
      const p = document.createElementNS(ns, 'path');
      p.setAttribute('d', ICON_PATHS[name]);
      svg.appendChild(p);
      return svg;
    }

    function el(tag, cls, text) {
      const node = document.createElement(tag);
      if (cls) node.className = cls;
      if (text !== undefined) node.textContent = text;
      return node;
    }

    function iconButton(iconName, title, onClick) {
      const b = el('button', 'pane-btn');
      b.type = 'button';
      b.title = title;
      b.setAttribute('aria-label', title);
      b.appendChild(icon(iconName));
      b.addEventListener('click', onClick);
      return b;
    }

    // ------------------------------------------------------------ log

    const logState = { entries: [], unseenErrors: 0 };
    const logList = $('logList');
    const logCount = $('logCount');

    function addLog(level, message, time = Date.now()) {
      logState.entries.push({ level, message, time });
      if (logState.entries.length > 1000) logState.entries.shift();
      if (level === 'error' && currentView !== 'log') logState.unseenErrors++;

      const li = el('li', `log-row ${level}`);
      li.append(el('span', 'log-time', formatTime(time)), icon(level === 'error' ? 'warn' : level === 'warn' ? 'warn' : 'log', 'log-ic'), el('span', 'log-msg', message));
      logList.appendChild(li);
      while (logList.children.length > 1000) logList.firstChild.remove();
      if (currentView === 'log') li.scrollIntoView({ block: 'nearest' });
      updateCounts();
    }

    $('btnLogClear').addEventListener('click', () => {
      logState.entries = [];
      logState.unseenErrors = 0;
      logList.replaceChildren();
      updateCounts();
    });

    // ------------------------------------------------------------ diálogo de nome

    const nameEl = {
      modal: $('nameModal'),
      form: $('nameForm'),
      title: $('nameTitle'),
      input: $('nameInput'),
      hint: $('nameHint'),
      cancel: $('btnNameCancel'),
      ok: $('btnNameOk'),
    };

    /**
     * Pede um nome. `submit` valida no processo principal; se falhar, a
     * mensagem aparece no próprio diálogo e ele continua aberto.
     */
    function askName({ title, value = '', hint = '', okLabel = 'Confirmar', submit }) {
      nameEl.title.textContent = title;
      nameEl.hint.textContent = hint;
      nameEl.hint.classList.remove('error');
      nameEl.input.value = value;
      nameEl.ok.textContent = okLabel;
      nameEl.modal.classList.remove('hidden');
      nameEl.input.focus();
      const dot = value.lastIndexOf('.');
      nameEl.input.setSelectionRange(0, dot > 0 ? dot : value.length);

      return new Promise((resolve) => {
        const close = (result) => {
          nameEl.modal.classList.add('hidden');
          nameEl.form.removeEventListener('submit', onSubmit);
          nameEl.cancel.removeEventListener('click', onCancel);
          nameEl.modal.removeEventListener('keydown', onKey);
          resolve(result);
        };
        const onSubmit = async (event) => {
          event.preventDefault();
          const typed = nameEl.input.value.trim();
          if (!typed) return;
          const res = await submit(typed);
          if (!res.ok) {
            nameEl.hint.textContent = res.error;
            nameEl.hint.classList.add('error');
            nameEl.form.classList.remove('shake');
            void nameEl.form.offsetWidth;
            nameEl.form.classList.add('shake');
            return;
          }
          close(res);
        };
        const onCancel = () => close(null);
        const onKey = (event) => {
          if (event.key === 'Escape') {
            event.stopPropagation();
            close(null);
          }
        };
        nameEl.form.addEventListener('submit', onSubmit);
        nameEl.cancel.addEventListener('click', onCancel);
        nameEl.modal.addEventListener('keydown', onKey);
      });
    }

    // ------------------------------------------------------------ painel

    /**
     * Monta um painel. `side` é 'local' ou 'remote'; `ops` traz as chamadas
     * da ponte para aquele lado.
     */
    function createPane(side, root, ops) {
      const isLocal = side === 'local';
      const pane = {
        side,
        root,
        path: null,
        parent: null,
        entries: [],
        visible: [],
        selected: new Set(),
        anchor: null,
        focusIndex: -1,
        sort: { key: 'name', dir: 1 },
        filter: '',
        history: [],
        historyIndex: -1,
        loadToken: 0,
        loading: false,
        available: isLocal,
        other: null,
      };

      // --- cabeçalho
      const head = el('div', 'pane-head');
      const title = el('h2', `pane-title ${side}`, isLocal ? 'Arquivos locais' : 'Arquivos remotos');
      const filterLabel = el('label', 'pane-filter-label', 'Filtro:');
      const filter = el('input', 'pane-filter');
      filter.type = 'search';
      filter.spellcheck = false;
      filter.setAttribute('aria-label', `Filtrar ${title.textContent.toLowerCase()}`);
      filter.placeholder = '*.log';
      filterLabel.appendChild(filter);
      head.append(title, filterLabel);

      // --- barra de ferramentas
      const bar = el('div', 'pane-toolbar');
      const btn = {
        back: iconButton('back', 'Voltar (Alt+←)', () => goHistory(-1)),
        forward: iconButton('forward', 'Avançar (Alt+→)', () => goHistory(1)),
        up: iconButton('up', 'Pasta acima (Backspace)', () => pane.parent && navigate(pane.parent)),
        stop: iconButton('stop', 'Parar o carregamento', () => stopLoading()),
        refresh: iconButton('refresh', 'Atualizar (F5)', () => refresh()),
        home: iconButton('home', isLocal ? 'Pasta autorizada inicial' : 'Pasta inicial no servidor', () => goHome()),
        mkdir: iconButton('newFolder', 'Nova pasta (F7)', () => newFolder()),
        transfer: iconButton(isLocal ? 'upload' : 'download', isLocal ? 'Enviar seleção para o servidor (Ctrl+Enter)' : 'Baixar seleção para a pasta local (Ctrl+Enter)', () => transferSelection()),
      };
      btn.transfer.classList.add('accent');

      const pathForm = el('form', 'pane-path');
      const pathInput = el('input');
      pathInput.type = 'text';
      pathInput.spellcheck = false;
      pathInput.autocomplete = 'off';
      pathInput.setAttribute('aria-label', isLocal ? 'Caminho local' : 'Caminho no servidor');
      const datalist = el('datalist');
      datalist.id = `paths-${side}`;
      pathInput.setAttribute('list', datalist.id);
      pathForm.append(pathInput, datalist);
      pathForm.addEventListener('submit', (e) => {
        e.preventDefault();
        const target = pathInput.value.trim();
        if (target) navigate(target);
      });

      const menuBtn = iconButton('menu', isLocal ? 'Pastas autorizadas' : 'Mais opções', (e) => {
        const r = e.currentTarget.getBoundingClientRect();
        openMenu(r.left, r.bottom + 2, paneMenuItems());
      });

      const sep = () => el('span', 'pane-sep');
      bar.append(btn.back, btn.forward, btn.up, sep(), btn.stop, btn.refresh, btn.home, btn.mkdir, sep(), btn.transfer, pathForm, menuBtn);

      // --- tabela
      const columns = [
        { key: 'name', label: 'Nome' },
        { key: 'size', label: 'Tamanho', num: true },
        { key: 'type', label: 'Tipo' },
        { key: 'mtime', label: 'Modificado' },
        { key: 'attr', label: isLocal ? 'Atributos' : 'Permissões' },
      ];
      const table = el('div', 'pane-table');
      const header = el('div', 'pane-row pane-header');
      header.setAttribute('role', 'row');
      for (const col of columns) {
        const h = el('button', `pane-col col-${col.key}${col.num ? ' num' : ''}`, col.label);
        h.type = 'button';
        h.dataset.key = col.key;
        h.addEventListener('click', () => {
          pane.sort = { key: col.key, dir: pane.sort.key === col.key ? -pane.sort.dir : 1 };
          render();
        });
        header.appendChild(h);
      }
      const rows = el('div', 'pane-rows');
      rows.tabIndex = 0;
      rows.setAttribute('role', 'listbox');
      rows.setAttribute('aria-multiselectable', 'true');
      rows.setAttribute('aria-label', title.textContent);
      const overlay = el('div', 'pane-overlay hidden');
      table.append(header, rows, overlay);

      const status = el('div', 'pane-status');
      const statusText = el('span', 'pane-status-text');
      const statusMsg = el('span', 'pane-status-msg');
      status.append(statusText, statusMsg);

      root.append(head, bar, table, status);

      // --- estado → tela

      function setMessage(text, kind = 'error') {
        statusMsg.textContent = text || '';
        statusMsg.className = `pane-status-msg ${text ? kind : ''}`;
        if (text && kind === 'error') addLog('error', `${isLocal ? 'Local' : 'Remoto'}: ${text}`);
      }

      function showOverlay(message, action) {
        overlay.replaceChildren();
        if (!message) {
          overlay.classList.add('hidden');
          return;
        }
        overlay.appendChild(el('p', 'pane-overlay-text', message));
        if (action) {
          const b = el('button', 'btn primary', action.label);
          b.type = 'button';
          b.addEventListener('click', action.run);
          overlay.appendChild(b);
        }
        overlay.classList.remove('hidden');
      }

      function updateToolbar() {
        const off = !pane.available;
        btn.back.disabled = off || pane.historyIndex <= 0;
        btn.forward.disabled = off || pane.historyIndex >= pane.history.length - 1;
        btn.up.disabled = off || !pane.parent || pane.loading;
        btn.stop.disabled = !pane.loading;
        btn.refresh.disabled = off || !pane.path || pane.loading;
        btn.home.disabled = off;
        btn.mkdir.disabled = off || !pane.path;
        btn.transfer.disabled = off || !pane.path || pane.selected.size === 0 || !pane.other.available || !pane.other.path;
        pathInput.disabled = off;
        filter.disabled = off;
        table.classList.toggle('loading', pane.loading);
      }

      function sortedEntries() {
        const { key, dir } = pane.sort;
        const value = (e) => {
          switch (key) {
            case 'size': return e.type === 'file' ? e.size : -1;
            case 'type': return typeLabel(e);
            case 'mtime': return e.mtimeMs || 0;
            case 'attr': return isLocal ? attrString(e) : e.mode || 0;
            default: return e.name;
          }
        };
        return pane.entries
          .filter((e) => matchesFilter(e.name, pane.filter))
          .sort((a, b) => {
            const ad = a.type === 'dir' ? 0 : 1;
            const bd = b.type === 'dir' ? 0 : 1;
            if (ad !== bd) return ad - bd; // pastas sempre primeiro
            const va = value(a);
            const vb = value(b);
            const cmp = typeof va === 'number' ? va - vb : String(va).localeCompare(String(vb), 'pt-BR', { sensitivity: 'base', numeric: true });
            return cmp * dir || a.name.localeCompare(b.name, 'pt-BR', { sensitivity: 'base' });
          });
      }

      function attrString(e) {
        if (!isLocal) return '';
        return `${e.readOnly ? 'R' : ''}${e.hidden ? 'H' : ''}${e.type === 'link' ? 'L' : ''}` || 'A';
      }

      function blockedReason(e) {
        if (isLocal) return e.blocked || (e.type === 'link' ? 'links e junctions não são seguidos' : null);
        return e.unsafe ? `nome inseguro para gravar nesta máquina: ${e.unsafe}` : null;
      }

      function render() {
        pane.visible = sortedEntries();
        rows.replaceChildren();

        for (const h of header.children) {
          h.classList.toggle('sorted', h.dataset.key === pane.sort.key);
          h.classList.toggle('desc', h.dataset.key === pane.sort.key && pane.sort.dir < 0);
        }

        if (pane.path && pane.visible.length === 0) {
          rows.appendChild(el('p', 'pane-empty', pane.filter ? 'Nenhum item corresponde ao filtro.' : 'Pasta vazia.'));
        }

        pane.visible.forEach((entry, index) => {
          const row = el('div', 'pane-row');
          row.setAttribute('role', 'option');
          row.dataset.index = String(index);
          row.draggable = true;
          row.style.setProperty('--i', Math.min(index, 14));
          const blocked = blockedReason(entry);
          if (blocked) {
            row.classList.add('blocked');
            row.title = blocked;
          }
          if (entry.hidden) row.classList.add('dim');

          const nameCell = el('span', 'pane-cell col-name');
          const iconName = blocked && !isLocal ? 'warn' : entry.blocked ? 'lock' : entry.symlink || entry.type === 'link' ? 'link' : entry.type === 'dir' ? 'folder' : 'file';
          nameCell.appendChild(icon(iconName, `ic-entry ${entry.type}`));
          nameCell.appendChild(el('span', 'pane-name', isLocal ? entry.name : entry.displayName || entry.name));

          row.append(
            nameCell,
            el('span', 'pane-cell col-size num', entry.type === 'file' ? numberFmt.format(entry.size) : ''),
            el('span', 'pane-cell col-type', typeLabel(entry)),
            el('span', 'pane-cell col-mtime', formatDate(entry.mtimeMs)),
            el('span', 'pane-cell col-attr mono', isLocal ? attrString(entry) : modeString(entry.mode || 0, entry.type))
          );
          rows.appendChild(row);
        });

        paintSelection();
        updateStatus();
        updateToolbar();
      }

      function paintSelection() {
        for (const row of rows.querySelectorAll('.pane-row')) {
          const entry = pane.visible[Number(row.dataset.index)];
          const sel = pane.selected.has(entry.name);
          row.classList.toggle('selected', sel);
          row.classList.toggle('focused', Number(row.dataset.index) === pane.focusIndex);
          row.setAttribute('aria-selected', String(sel));
        }
      }

      function updateStatus() {
        const total = pane.visible.length;
        const sel = pane.visible.filter((e) => pane.selected.has(e.name));
        const bytes = sel.reduce((n, e) => n + (e.type === 'file' ? e.size : 0), 0);
        let text = pane.path ? `${numberFmt.format(total)} ${total === 1 ? 'item' : 'itens'}` : '';
        if (pane.entries.length !== total) text += ` (de ${numberFmt.format(pane.entries.length)})`;
        if (sel.length) text += ` · ${sel.length} selecionado(s), ${formatBytes(bytes)}`;
        statusText.textContent = text;
        updateToolbar();
      }

      // --- navegação

      async function navigate(target, { fromHistory = false } = {}) {
        if (!pane.available) return;
        const token = ++pane.loadToken;
        pane.loading = true;
        updateToolbar();
        const res = await ops.list(target);
        if (token !== pane.loadToken) return; // carregamento parado ou substituído
        pane.loading = false;

        if (!res.ok) {
          setMessage(res.error);
          pathInput.value = pane.path || '';
          updateToolbar();
          return;
        }

        const listing = res.listing;
        const changedDir = listing.path !== pane.path;
        pane.path = listing.path;
        pane.parent = listing.parent;
        pane.entries = listing.entries;
        pathInput.value = listing.path;
        // Como no Bitvise: num caminho longo, o que importa é o final.
        requestAnimationFrame(() => { pathInput.scrollLeft = pathInput.scrollWidth; });
        if (changedDir) {
          pane.selected.clear();
          pane.focusIndex = -1;
          if (!fromHistory) {
            pane.history = pane.history.slice(0, pane.historyIndex + 1);
            pane.history.push(listing.path);
            pane.historyIndex = pane.history.length - 1;
          }
          rememberPath(listing.path);
        }
        setMessage(listing.truncated ? 'Pasta grande: mostrando só os primeiros itens.' : '', 'info');
        showOverlay(null);
        render();
      }

      function refresh() {
        if (pane.path) navigate(pane.path);
      }

      function stopLoading() {
        pane.loadToken++;
        pane.loading = false;
        setMessage('Carregamento interrompido.', 'info');
        updateToolbar();
      }

      function goHistory(delta) {
        const i = pane.historyIndex + delta;
        if (i < 0 || i >= pane.history.length) return;
        pane.historyIndex = i;
        navigate(pane.history[i], { fromHistory: true });
      }

      const remembered = [];
      function rememberPath(p) {
        if (remembered.includes(p)) return;
        remembered.unshift(p);
        remembered.length = Math.min(remembered.length, 30);
        fillDatalist();
      }

      function fillDatalist(extra = []) {
        datalist.replaceChildren(...[...new Set([...extra, ...remembered])].map((p) => {
          const o = document.createElement('option');
          o.value = p;
          return o;
        }));
      }

      async function goHome() {
        if (isLocal) {
          const res = await api.localRoots();
          if (res.ok && res.roots.length) navigate(res.roots[0]);
          else showNoRoots();
        } else {
          navigate(null);
        }
      }

      // --- seleção

      function entryAt(index) {
        return pane.visible[index];
      }

      function selectIndex(index, { toggle = false, range = false } = {}) {
        const entry = entryAt(index);
        if (!entry) return;
        if (range && pane.anchor !== null) {
          const [a, b] = [Math.min(pane.anchor, index), Math.max(pane.anchor, index)];
          if (!toggle) pane.selected.clear();
          for (let i = a; i <= b; i++) pane.selected.add(entryAt(i).name);
        } else if (toggle) {
          if (pane.selected.has(entry.name)) pane.selected.delete(entry.name);
          else pane.selected.add(entry.name);
          pane.anchor = index;
        } else {
          pane.selected.clear();
          pane.selected.add(entry.name);
          pane.anchor = index;
        }
        pane.focusIndex = index;
        paintSelection();
        updateStatus();
        const row = rows.querySelector(`.pane-row[data-index="${index}"]`);
        if (row) row.scrollIntoView({ block: 'nearest' });
      }

      function selectedEntries() {
        return pane.visible.filter((e) => pane.selected.has(e.name));
      }

      function fullPath(name) {
        if (isLocal) {
          const sep = pane.path.includes('\\') ? '\\' : '/';
          return pane.path.endsWith(sep) ? pane.path + name : pane.path + sep + name;
        }
        return pane.path === '/' ? `/${name}` : `${pane.path}/${name}`;
      }

      rows.addEventListener('mousedown', (e) => {
        const row = e.target.closest('.pane-row');
        rows.focus();
        if (!row) {
          if (e.button === 0) {
            pane.selected.clear();
            paintSelection();
            updateStatus();
          }
          return;
        }
        const index = Number(row.dataset.index);
        // Clique direito numa linha já selecionada mantém a seleção.
        if (e.button === 2 && pane.selected.has(entryAt(index).name)) return;
        selectIndex(index, { toggle: e.ctrlKey || e.metaKey, range: e.shiftKey });
      });

      rows.addEventListener('dblclick', (e) => {
        const row = e.target.closest('.pane-row');
        if (row) open(entryAt(Number(row.dataset.index)));
      });

      rows.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        openMenu(e.clientX, e.clientY, rowMenuItems());
      });

      // --- ações

      function open(entry) {
        if (!entry) return;
        const reason = blockedReason(entry);
        if (entry.type === 'dir') {
          if (isLocal && reason) {
            setMessage(`"${entry.name}" é ${reason}.`);
            return;
          }
          navigate(fullPath(entry.name));
        } else if (entry.type === 'file') {
          transfer([entry]);
        } else {
          setMessage(reason || 'Este item não pode ser aberto.');
        }
      }

      function transferSelection() {
        const sel = selectedEntries();
        if (sel.length) transfer(sel);
      }

      /** Envia (local) ou baixa (remoto) os itens para a pasta aberta no outro painel. */
      async function transfer(entries, targetDir = null) {
        const dest = targetDir || pane.other.path;
        if (!pane.other.available || !dest) {
          setMessage(isLocal ? 'Conecte-se e abra uma pasta no servidor para enviar.' : 'Abra uma pasta local (autorizada) para receber o download.');
          return;
        }
        const usable = entries.filter((e) => {
          const reason = blockedReason(e);
          if (reason) addLog('warn', `Não transferido: ${isLocal ? e.name : e.displayName || e.name} — ${reason}`);
          return !reason && (e.type === 'file' || e.type === 'dir');
        });
        if (!usable.length) {
          setMessage('Nada a transferir na seleção.');
          return;
        }
        const paths = usable.map((e) => fullPath(e.name));
        const res = isLocal ? await api.queueUpload(paths, dest) : await api.queueDownload(paths, dest);
        if (!res.ok) {
          setMessage(res.error);
        } else if (res.batch && res.batch.cancelled) {
          setMessage('Transferência cancelada.', 'info');
        } else {
          setMessage('');
        }
      }

      async function newFolder() {
        if (!pane.path) return;
        const res = await askName({
          title: 'Nova pasta',
          hint: `Em ${pane.path}`,
          okLabel: 'Criar',
          submit: (name) => ops.mkdir(pane.path, name),
        });
        if (res) {
          addLog('info', `Pasta criada: ${res.path}`);
          refresh();
        }
      }

      async function rename() {
        const [entry] = selectedEntries();
        if (!entry) return;
        const res = await askName({
          title: 'Renomear',
          value: isLocal || !entry.unsafe ? entry.name : '',
          hint: 'O item continua na mesma pasta.',
          okLabel: 'Renomear',
          submit: (name) => ops.rename(fullPath(entry.name), name),
        });
        if (res) {
          addLog('info', `Renomeado: ${isLocal ? entry.name : entry.displayName || entry.name} → ${res.path}`);
          refresh();
        }
      }

      async function remove() {
        const sel = selectedEntries();
        if (!sel.length) return;
        // A confirmação é nativa, no processo principal.
        const res = await ops.remove(sel.map((e) => fullPath(e.name)));
        if (!res.ok) {
          setMessage(res.error);
          return;
        }
        if (!res.canceled) {
          if (res.errors && res.errors.length) setMessage(res.errors.join(' | '));
          refresh();
        }
      }

      // --- menus

      function rowMenuItems() {
        const sel = selectedEntries();
        const one = sel.length === 1 ? sel[0] : null;
        const items = [];
        if (one && one.type === 'dir') items.push({ label: 'Abrir', run: () => open(one), key: 'Enter' });
        if (sel.length) {
          items.push({ label: isLocal ? 'Enviar para o servidor' : 'Baixar para a pasta local', icon: isLocal ? 'upload' : 'download', run: transferSelection, key: 'Ctrl+Enter', disabled: !pane.other.available || !pane.other.path });
          if (!isLocal && one && one.type === 'file') items.push({ label: 'Baixar como...', run: async () => { const r = await api.sftpDownloadAs(fullPath(one.name)); if (!r.ok) setMessage(r.error); } });
          items.push({ sep: true });
          if (one) items.push({ label: 'Renomear', run: rename, key: 'F2' });
          items.push({ label: isLocal ? 'Mover para a Lixeira' : 'Apagar', run: remove, key: 'Del', danger: true });
          items.push({ sep: true });
        }
        return items.concat(paneMenuItems());
      }

      function paneMenuItems() {
        const items = [
          { label: 'Nova pasta', icon: 'newFolder', run: newFolder, key: 'F7', disabled: !pane.path },
          { label: 'Atualizar', icon: 'refresh', run: refresh, key: 'F5', disabled: !pane.path },
        ];
        if (isLocal) {
          items.push({ sep: true }, { label: 'Abrir pasta... (autorizar)', run: addRoot });
          items.push({ label: 'Remover autorização desta pasta', run: removeRoot, disabled: !pane.path });
          items.push({ sep: true, label: 'Pastas autorizadas' });
          for (const r of authorizedRoots) items.push({ label: r, run: () => navigate(r), mono: true });
        } else {
          items.push({ sep: true }, { label: 'Enviar de outra pasta...', icon: 'upload', run: async () => { const r = await api.sftpUploadFrom(pane.path); if (!r.ok) setMessage(r.error); }, disabled: !pane.path || !pane.available });
        }
        return items;
      }

      // --- pastas autorizadas (só local)

      let authorizedRoots = [];

      async function loadRoots() {
        const res = await api.localRoots();
        authorizedRoots = res.ok ? res.roots : [];
        fillDatalist(authorizedRoots);
        return authorizedRoots;
      }

      function showNoRoots() {
        pane.path = null;
        pane.entries = [];
        pathInput.value = '';
        render();
        showOverlay('Escolha uma pasta deste computador para trabalhar. Só as pastas que você autorizar aparecem aqui — e locais sensíveis como .ssh e AppData continuam bloqueados.', { label: 'Abrir pasta...', run: addRoot });
      }

      async function addRoot() {
        const res = await api.localAddRoot();
        if (!res.ok) {
          setMessage(res.error);
          return;
        }
        if (res.canceled) return;
        await loadRoots();
        navigate(res.root);
      }

      async function removeRoot() {
        const root = authorizedRoots.find((r) => pane.path === r || pane.path.startsWith(r.endsWith('\\') || r.endsWith('/') ? r : r + (r.includes('\\') ? '\\' : '/')));
        if (!root) return;
        await api.localRemoveRoot(root);
        addLog('info', `Autorização removida: ${root}`);
        const roots = await loadRoots();
        if (roots.length) navigate(roots[0]);
        else showNoRoots();
      }

      // --- teclado

      rows.addEventListener('keydown', (e) => {
        const n = pane.visible.length;
        const at = pane.focusIndex;
        const entry = entryAt(at);
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          const next = Math.max(0, Math.min(n - 1, at + (e.key === 'ArrowDown' ? 1 : -1)));
          selectIndex(next, { range: e.shiftKey });
        } else if (e.key === 'Home' || e.key === 'End') {
          e.preventDefault();
          if (n) selectIndex(e.key === 'Home' ? 0 : n - 1, { range: e.shiftKey });
        } else if (e.key === 'Enter') {
          e.preventDefault();
          if (e.ctrlKey) transferSelection();
          else if (entry) open(entry);
        } else if (e.key === 'Backspace' || (e.altKey && e.key === 'ArrowUp')) {
          e.preventDefault();
          if (pane.parent) navigate(pane.parent);
        } else if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
          e.preventDefault();
          goHistory(e.key === 'ArrowLeft' ? -1 : 1);
        } else if (e.key === 'F2') {
          e.preventDefault();
          rename();
        } else if (e.key === 'F5') {
          e.preventDefault();
          refresh();
        } else if (e.key === 'F7') {
          e.preventDefault();
          newFolder();
        } else if (e.key === 'Delete') {
          e.preventDefault();
          remove();
        } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
          e.preventDefault();
          pane.visible.forEach((v) => pane.selected.add(v.name));
          paintSelection();
          updateStatus();
        } else if (e.key === 'Tab' && !e.shiftKey) {
          e.preventDefault();
          pane.other.rows.focus();
        } else if (e.key === 'Escape') {
          pane.selected.clear();
          paintSelection();
          updateStatus();
        }
      });

      filter.addEventListener('input', () => {
        pane.filter = filter.value;
        render();
      });

      // --- arrastar de um painel para o outro

      rows.addEventListener('dragstart', (e) => {
        const row = e.target.closest('.pane-row');
        if (!row) return;
        const entry = entryAt(Number(row.dataset.index));
        if (!pane.selected.has(entry.name)) selectIndex(Number(row.dataset.index));
        // Só um marcador interno: nenhum caminho vai para o sistema.
        e.dataTransfer.setData('application/x-sftp-pane', side);
        e.dataTransfer.effectAllowed = 'copy';
        dragSource = pane;
      });
      rows.addEventListener('dragend', () => {
        dragSource = null;
        clearDropMarks();
      });

      rows.addEventListener('dragover', (e) => {
        if (!dragSource || dragSource === pane || !pane.available || !pane.path) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        clearDropMarks();
        const row = e.target.closest('.pane-row');
        const entry = row && entryAt(Number(row.dataset.index));
        if (entry && entry.type === 'dir' && !blockedReason(entry)) row.classList.add('drop-into');
        else table.classList.add('drop-target');
      });
      rows.addEventListener('dragleave', (e) => {
        if (!rows.contains(e.relatedTarget)) clearDropMarks();
      });
      rows.addEventListener('drop', (e) => {
        if (!dragSource || dragSource === pane) return;
        e.preventDefault();
        const row = e.target.closest('.pane-row');
        const entry = row && entryAt(Number(row.dataset.index));
        const into = entry && entry.type === 'dir' && !blockedReason(entry) ? fullPath(entry.name) : null;
        const source = dragSource;
        clearDropMarks();
        dragSource = null;
        source.transfer(source.selectedEntries(), into);
      });

      function clearDropMarks() {
        table.classList.remove('drop-target');
        for (const r of rows.querySelectorAll('.drop-into')) r.classList.remove('drop-into');
      }

      // --- disponibilidade

      function setAvailable(available) {
        pane.available = available;
        if (!available) {
          pane.path = null;
          pane.parent = null;
          pane.entries = [];
          pane.selected.clear();
          pane.history = [];
          pane.historyIndex = -1;
          pathInput.value = '';
          render();
          showOverlay('Conecte-se a um servidor para ver os arquivos remotos.');
        } else {
          showOverlay(null);
        }
        updateToolbar();
      }

      Object.assign(pane, {
        rows, navigate, refresh, goHome, setAvailable, transfer, selectedEntries, loadRoots, showNoRoots, render, updateToolbar,
      });
      // Getter definido à parte: Object.assign copiaria só o valor do momento.
      Object.defineProperty(pane, 'loaded', { get: () => pane.path !== null });
      return pane;
    }

    let dragSource = null;

    // ------------------------------------------------------------ menu de contexto

    const ctx = $('ctxMenu');

    function openMenu(x, y, items) {
      ctx.replaceChildren();
      for (const item of items) {
        if (item.sep) {
          const li = el('li', 'ctx-sep');
          li.setAttribute('role', 'separator');
          if (item.label) li.appendChild(el('span', 'ctx-section', item.label));
          ctx.appendChild(li);
          continue;
        }
        const li = el('li');
        const b = el('button', `ctx-item${item.danger ? ' danger' : ''}${item.mono ? ' mono' : ''}`);
        b.type = 'button';
        b.setAttribute('role', 'menuitem');
        b.disabled = Boolean(item.disabled);
        b.append(item.icon ? icon(item.icon) : el('span', 'ic'), el('span', 'ctx-label', item.label), el('span', 'ctx-key', item.key || ''));
        b.addEventListener('click', () => {
          closeMenu();
          item.run();
        });
        li.appendChild(b);
        ctx.appendChild(li);
      }
      ctx.classList.remove('hidden');
      const w = ctx.offsetWidth;
      const h = ctx.offsetHeight;
      ctx.style.left = `${Math.min(x, window.innerWidth - w - 6)}px`;
      ctx.style.top = `${Math.min(y, window.innerHeight - h - 6)}px`;
      const first = ctx.querySelector('.ctx-item:not(:disabled)');
      if (first) first.focus();
    }

    function closeMenu() {
      ctx.classList.add('hidden');
    }

    document.addEventListener('mousedown', (e) => {
      if (!ctx.contains(e.target)) closeMenu();
    });
    ctx.addEventListener('keydown', (e) => {
      const items = [...ctx.querySelectorAll('.ctx-item:not(:disabled)')];
      const i = items.indexOf(document.activeElement);
      if (e.key === 'Escape') {
        e.stopPropagation();
        closeMenu();
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const next = items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length];
        if (next) next.focus();
      }
    });
    window.addEventListener('blur', closeMenu);
    window.addEventListener('resize', closeMenu);

    // ------------------------------------------------------------ os dois painéis

    const local = createPane('local', $('paneLocal'), {
      list: (p) => api.localList(p),
      mkdir: (dir, name) => api.localMkdir(dir, name),
      rename: (p, name) => api.localRename(p, name),
      remove: (paths) => api.localDelete(paths),
    });
    const remote = createPane('remote', $('paneRemote'), {
      list: (p) => api.sftpList(p),
      mkdir: (dir, name) => api.sftpMkdir(dir, name),
      rename: (p, name) => api.sftpRename(p, name),
      remove: (paths) => api.sftpDelete(paths),
    });
    local.other = remote;
    remote.other = local;

    // Divisória arrastável entre os painéis.
    const panes = $('panes');
    const splitter = $('paneSplitter');
    splitter.addEventListener('pointerdown', (e) => {
      splitter.setPointerCapture(e.pointerId);
      splitter.classList.add('dragging');
      const rect = panes.getBoundingClientRect();
      const move = (ev) => {
        const ratio = Math.min(0.8, Math.max(0.2, (ev.clientX - rect.left) / rect.width));
        panes.style.setProperty('--split', `${(ratio * 100).toFixed(1)}%`);
      };
      const up = () => {
        splitter.classList.remove('dragging');
        splitter.removeEventListener('pointermove', move);
        splitter.removeEventListener('pointerup', up);
      };
      splitter.addEventListener('pointermove', move);
      splitter.addEventListener('pointerup', up);
    });
    splitter.addEventListener('dblclick', () => panes.style.removeProperty('--split'));

    // ------------------------------------------------------------ filas

    const queueItems = new Map();
    const samples = new Map(); // id -> [tempo, bytes] para a velocidade
    const ACTIVE = new Set(['queued', 'running']);
    const STATUS_TEXT = { queued: 'Na fila', running: 'Transferindo', done: 'Concluído', error: 'Falhou', cancelled: 'Cancelado', skipped: 'Pulado' };

    function buildQueueView(direction, container) {
      const toolbar = el('div', 'queue-toolbar');
      toolbar.append(
        el('span', 'queue-title', direction === 'upload' ? 'Envios para o servidor' : 'Downloads para esta máquina'),
        el('span', 'sftp-spacer')
      );
      const cancelAll = el('button', 'btn ghost', 'Cancelar pendentes');
      cancelAll.type = 'button';
      cancelAll.addEventListener('click', () => api.queueCancelAll(direction));
      const clear = el('button', 'btn ghost', 'Limpar concluídos');
      clear.type = 'button';
      clear.addEventListener('click', () => api.queueClear(direction));
      toolbar.append(cancelAll, clear);

      const table = el('div', 'queue-table');
      const header = el('div', 'queue-row queue-header');
      for (const label of ['', 'Nome', direction === 'upload' ? 'Destino no servidor' : 'Destino local', 'Tamanho', 'Progresso', 'Velocidade', 'Estado', '']) {
        header.appendChild(el('span', 'queue-cell', label));
      }
      const body = el('div', 'queue-body');
      const empty = el('p', 'pane-empty', 'Nenhuma transferência.');
      table.append(header, body);
      container.append(toolbar, table, empty);
      return { body, empty };
    }

    const queueViews = {
      upload: buildQueueView('upload', $('viewUpload')),
      download: buildQueueView('download', $('viewDownload')),
    };

    function upsertQueueItem(item) {
      const prev = queueItems.get(item.id);
      queueItems.set(item.id, item);
      const view = queueViews[item.direction];

      let row = view.body.querySelector(`[data-id="${item.id}"]`);
      if (!row) {
        row = createQueueRow(item);
        view.body.prepend(row);
      }
      updateQueueRow(row, item, prev);
      view.empty.classList.toggle('hidden', view.body.children.length > 0);

      // Um envio concluído muda a pasta remota; um download, a local.
      if (item.status === 'done' && (!prev || prev.status !== 'done')) {
        scheduleRefresh(item.direction === 'upload' ? remote : local);
      }
      updateCounts();
    }

    const refreshTimers = new Map();
    function scheduleRefresh(pane) {
      clearTimeout(refreshTimers.get(pane.side));
      refreshTimers.set(pane.side, setTimeout(() => pane.loaded && pane.refresh(), 400));
    }

    function createQueueRow(item) {
      const row = el('div', 'queue-row');
      row.dataset.id = String(item.id);
      const progress = el('span', 'queue-cell queue-progress');
      const bar = el('span', 'qbar');
      bar.appendChild(el('span', 'qbar-fill'));
      progress.append(bar, el('span', 'qpct'));
      const cancel = el('button', 'pane-btn small');
      cancel.type = 'button';
      cancel.title = 'Cancelar';
      cancel.appendChild(icon('x'));
      cancel.addEventListener('click', () => api.queueCancel(item.id));

      row.append(
        icon(item.direction === 'upload' ? 'upload' : 'download', `qdir ${item.direction}`),
        el('span', 'queue-cell qname'),
        el('span', 'queue-cell qdest mono'),
        el('span', 'queue-cell num qsize'),
        progress,
        el('span', 'queue-cell num qspeed'),
        el('span', 'queue-cell qstatus'),
        cancel
      );
      return row;
    }

    function updateQueueRow(row, item) {
      row.className = `queue-row status-${item.status}`;
      row.querySelector('.qname').textContent = item.name;
      row.querySelector('.qname').title = item.name;
      const dest = item.direction === 'upload' ? item.remotePath : item.localPath;
      row.querySelector('.qdest').textContent = dest || '';
      row.querySelector('.qdest').title = dest || '';
      row.querySelector('.qsize').textContent = item.status === 'skipped' ? '' : formatBytes(item.size);

      const ratio = item.size > 0 ? Math.min(1, item.transferred / item.size) : item.status === 'done' ? 1 : 0;
      row.querySelector('.qbar-fill').style.transform = `scaleX(${ratio})`;
      row.querySelector('.qpct').textContent = item.status === 'skipped' ? '' : `${Math.round(ratio * 100)}%`;

      // Velocidade pela diferença entre duas atualizações.
      let speedText = '';
      if (item.status === 'running') {
        const now = Date.now();
        const last = samples.get(item.id);
        if (last && now > last[0]) {
          const speed = ((item.transferred - last[1]) * 1000) / (now - last[0]);
          if (speed > 0) {
            const eta = (item.size - item.transferred) / speed;
            speedText = `${formatBytes(Math.round(speed))}/s · ${formatDuration(eta)}`;
          }
        }
        samples.set(item.id, [now, item.transferred]);
      } else {
        samples.delete(item.id);
      }
      if (speedText) row.querySelector('.qspeed').textContent = speedText;
      else if (item.status !== 'running') row.querySelector('.qspeed').textContent = '';

      const st = row.querySelector('.qstatus');
      st.textContent = item.error ? `${STATUS_TEXT[item.status]}: ${item.error}` : STATUS_TEXT[item.status] || item.status;
      st.title = st.textContent;
      row.querySelector('.pane-btn').hidden = !ACTIVE.has(item.status);
    }

    function updateCounts() {
      const items = [...queueItems.values()];
      for (const dir of ['upload', 'download']) {
        const n = items.filter((i) => i.direction === dir && ACTIVE.has(i.status)).length;
        const badge = $(`${dir}Count`);
        badge.textContent = String(n);
        badge.classList.toggle('hidden', n === 0);
      }
      const active = items.filter((i) => ACTIVE.has(i.status)).length;
      const tabBadge = $('sftpBadge');
      tabBadge.textContent = String(active);
      tabBadge.classList.toggle('hidden', active === 0);

      logCount.textContent = String(logState.unseenErrors);
      logCount.classList.toggle('hidden', logState.unseenErrors === 0);
    }

    api.onQueueItem(upsertQueueItem);
    api.onQueueLog((entry) => addLog(entry.level, entry.message, entry.time));
    api.onQueueCleared(({ direction }) => {
      for (const [id, item] of queueItems) {
        if ((!direction || item.direction === direction) && !ACTIVE.has(item.status)) {
          queueItems.delete(id);
          const row = document.querySelector(`.queue-row[data-id="${id}"]`);
          if (row) row.remove();
        }
      }
      for (const v of Object.values(queueViews)) v.empty.classList.toggle('hidden', v.body.children.length > 0);
      updateCounts();
    });

    // ------------------------------------------------------------ sub-abas

    let currentView = 'browse';
    const views = { browse: $('viewBrowse'), upload: $('viewUpload'), download: $('viewDownload'), log: $('viewLog') };
    const tabs = [...document.querySelectorAll('.xfer-tab')];
    for (const tab of tabs) {
      tab.addEventListener('click', () => showView(tab.dataset.view));
    }

    function showView(name) {
      currentView = name;
      for (const tab of tabs) {
        const active = tab.dataset.view === name;
        tab.classList.toggle('active', active);
        tab.setAttribute('aria-selected', String(active));
      }
      for (const [key, view] of Object.entries(views)) view.classList.toggle('hidden', key !== name);
      if (name === 'log') {
        logState.unseenErrors = 0;
        updateCounts();
        if (logList.lastChild) logList.lastChild.scrollIntoView({ block: 'nearest' });
      }
    }

    // ------------------------------------------------------------ ciclo de vida

    let firstShow = true;
    $('panelFiles').addEventListener('panel-shown', async () => {
      if (firstShow) {
        firstShow = false;
        const roots = await local.loadRoots();
        if (roots.length) local.navigate(roots[0]);
        else local.showNoRoots();
      }
      if (remote.available && !remote.loaded) remote.navigate(null);
      (local.loaded ? local : remote).rows.focus();
    });

    api.onStatusChange((info) => {
      if (info.status === 'connected') {
        remote.setAvailable(true);
        addLog('info', 'Sessão SSH ativa: SFTP disponível.');
        if (!$('panelFiles').classList.contains('hidden')) remote.navigate(null);
      } else if (['disconnected', 'closed', 'hostkey-rejected', 'error'].includes(info.status)) {
        if (remote.available) addLog('warn', 'Sessão encerrada: painel remoto desconectado.');
        remote.setAvailable(false);
      }
      local.updateToolbar();
    });

    remote.setAvailable(false);
    local.render();
    updateCounts();
    api.queueList().then((list) => (Array.isArray(list) ? list : []).forEach(upsertQueueItem));
  });
})();
