# SSH Terminal Prototype (Electron + Node.js + ssh2 + xterm.js)

*[Versão em português](README.md)*

A working SSH client written to understand how GUI terminal clients (PuTTY,
Bitvise, Termius) are put together internally. Interactive terminal with a
remote PTY, host identity verification, local tunnels, a dual-pane SFTP file
browser and saved connections.

> **Status:** study prototype, not production software.
> See [Known limitations](#known-limitations) before pointing it at a server you
> care about.

## Why I built it

I spend much of my working day in SSH sessions against Linux servers, and I had
never stopped to think about what the terminal client itself is doing. A GUI SSH
client solves three problems at once:

1. **Speak the SSH protocol** — handshake, server identity verification,
   authentication, channel multiplexing
2. **Allocate and drive a PTY** (pseudo-terminal) on the remote host, so that
   interactive programs (`vim`, `top`, `htop`) behave as they would on a real TTY
3. **Emulate a terminal locally** — interpret ANSI escape sequences, handle
   resizing, and render a character grid fast enough to feel instant

So I rebuilt a minimal version to find out. Nothing was decompiled and no
third-party source was used: the behaviour of existing clients served as the
specification, and the implementation is my own on top of open libraries.

## What it does

- **Interactive terminal** with a remote PTY (`xterm-256color`), GPU rendering,
  scrollback search (Ctrl+Shift+F), correct CJK and emoji width, resizing
  propagated to the server, and OSC 8 hyperlinks behind a confirmation.
- **Host identity verification** following the OpenSSH model: SHA-256
  fingerprint, confirmation on first connection, and **refusal** when the key
  changes.
- **Local tunnels** (`ssh -L`), multiplexed over the existing session, always
  listening on `127.0.0.1`.
- **SFTP files** over the same session: dual local/remote panes, upload and
  download queues with whole directories, conflicts, cancellation and a log.
- **Saved connections** holding name, host, port and username — the password is
  never stored, under any configuration.
- **Copy and paste** via Ctrl+Shift+C/V and a context menu, with a confirmation
  before pasting multiple lines — Ctrl+C and Ctrl+V still go to the server.
- **Preferences** for palette, font and terminal behaviour, applied live and
  validated in the main process.

## Inside

The decoupled architecture standard to Electron-based terminals such as the VS
Code terminal, Hyper and Tabby: three processes, with one rule organising
everything — **the renderer never touches the network, the disk or a credential.**

```
Renderer  (xterm.js, UI)            draws, and sends messages
   ↕  contextBridge                 21 methods, no Node
Main      (ssh2, fs, dialogs)       speaks SSH, writes files, decides what is allowed
   ↕  socket
Remote SSH server
```

The SSH socket lives in the main process, so the renderer makes no network
request at all — which is why its CSP has no `connect-src`.

**The implementation notes live in `docs/`, in Portuguese**, since they are a
study notebook: [architecture](docs/arquitetura.md),
[security](docs/seguranca.md), [features and design decisions](docs/recursos.md),
[library pitfalls](docs/armadilhas.md) and [tests](docs/testes.md).

## Running it

Requires Node.js 18 or newer.

```bash
cd ssh-terminal-prototype
npm install
npm start
```

Fill in host, port, username and password and click **Conectar**. On the first
connection to a server, confirm the fingerprint in the dialog — it is directly
comparable with the output of
`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the server. Point it at a
local container or a VM of your own.

```bash
npm test               # 161 checks: host identity, preferences, security, tunnels, SFTP, queues, IPC wiring
npm run test:electron  # the real app: window restrictions and the Files tab end to end
```

<details>
<summary>If <code>npm start</code> fails with "Electron failed to install correctly"</summary>

As of npm 11.20, install scripts are blocked by default and require per-package
approval. The `electron` package on npm is only a stub: the actual binary is
fetched by a `postinstall` script. With the script blocked, `npm install`
**succeeds** (`exit 0`, `info ok`) without downloading anything, and the failure
only surfaces at `npm start`.

```bash
npm install-scripts approve electron
rm -rf node_modules/electron        # Windows: Remove-Item -Recurse -Force node_modules\electron
npm install
```

Removing the directory is necessary: approving does not re-run the script for an
already-installed package, because npm considers the tree satisfied.

The other two blocked scripts, for `ssh2` and `cpu-features`, can stay blocked.
They build `cpu-features`, which is optional.

</details>

## Things I learned

**PTY allocation is not optional.** Without `client.shell({ term: 'xterm-256color' })`
you get a stream, but no job control, no line editing and no colours — full-screen
programs break entirely. The remote side needs to believe it is talking to a real
terminal.

**Resizing has to be propagated.** Refitting xterm.js locally is only half of it:
`stream.setWindow(rows, cols)` has to tell the remote PTY too, or `vim` keeps
drawing to the old dimensions.

**Electron's defaults are the security model.** `contextIsolation: true` and
`nodeIntegration: false` mean the renderer cannot reach `require`, the filesystem
or the network. Every capability has to be handed over deliberately through
`contextBridge`. That is restrictive on purpose, and it is why a compromised
renderer cannot read the user's SSH keys.

**Encryption is not authentication.** The host key check was the part I had always
taken for granted as an SSH *user* — that prompt on first connection is the whole
reason an encrypted session is also a session with the right machine.

**A library's silence is not agreement.** Three behaviours cost me real time and
are documented nowhere: `ssh2`'s `hostVerifier` accepts any host if the callback
returns a value, its `WriteStream` never emits `finish`, and xterm.js replaces
the `theme` object rather than merging it. The first one disables host
verification with no error at all.

## Known limitations

Documented on purpose — below is the distance between this prototype and a real
client:

- **Password authentication only.** Private keys, passphrases, the SSH agent and
  `keyboard-interactive` are not wired up, which means a server requiring 2FA is
  unreachable.
- **Credentials stay in memory** in the main process for the duration of the
  connection (`ssh2` keeps the config). In the renderer, the password field is
  cleared as soon as the session opens.
- **No terminal tabs and no session persistence** beyond profiles: one session at
  a time, and tunnels are not restored.
- **SFTP transfers do not resume.** An interrupted transfer restarts from zero;
  remote editing and directory sync do not exist. Deleting a remote directory
  requires it to be empty, by design.
- **Dragging from Explorer** onto the remote pane is not accepted: files outside
  the authorised directories go through "Enviar de outra pasta...".
- **Local forwarding only.** Remote (`ssh -R`) and dynamic/SOCKS (`ssh -D`) are
  not implemented.
- **Tunnels accept any program on this machine**, as `ssh -L` does. That includes
  the browser: when forwarding a web interface (a Proxmox panel, say), a malicious
  site can try to reach it over `127.0.0.1` (DNS rebinding). Close the tunnel when not using it.
- **`cpu-features` is not compiled.** An optional native dependency of `ssh2`,
  which works without it via the pure-JavaScript path.
- **Partial coverage.** The logic and the protocols are tested; the rest of the
  UI is checked by hand. Details in [tests](docs/testes.md).

## Built with

[Electron](https://www.electronjs.org/) ·
[ssh2](https://github.com/mscdex/ssh2) ·
[xterm.js](https://xtermjs.org/)

## License

MIT
