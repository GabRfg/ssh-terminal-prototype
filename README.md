# SSH Terminal Prototype (Electron + Node.js + ssh2 + xterm.js)

*[Versão em português](README.md)*

A working SSH client written to understand how GUI terminal clients (PuTTY,
Bitvise, Termius) are put together internally. It implements the decoupled
architecture standard to Electron-based terminals such as the VS Code terminal,
Hyper and Tabby.

> **Status:** study prototype, not production software.
> See [Known limitations](#8-known-limitations) before pointing it at a server
> you care about.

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

---

## 1. Architecture and IPC flow

Electron splits an app across two processes, and that split is the whole design
problem here: the renderer draws the terminal but must never touch Node.js, while
the SSH socket can only live in the main process.

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant Renderer as Renderer (index.html + xterm.js)
    participant Preload as Preload (contextBridge)
    participant Main as Main process (main.js)
    participant Service as SshService (ssh2.Client)
    participant Store as KnownHostsStore
    participant Server as Remote SSH server

    User->>Renderer: Enters credentials, clicks Connect
    Renderer->>Preload: window.terminalAPI.connect(config)
    Preload->>Main: ipcRenderer.send('ssh:connect', config)
    Main->>Service: sshService.connect(config)

    Service->>Server: SSH handshake begins (key exchange)
    Server-->>Service: Host public key
    Service->>Service: hostVerifier(key)
    Service->>Store: Look up recorded identity

    alt Unknown key
        Store-->>Service: No record
        Service-->>Renderer: host-key-prompt (type + fingerprint)
        User->>Renderer: Checks the fingerprint and decides
        Renderer->>Service: respondHostKey(accepted)
        Service->>Store: Record identity, if accepted
    else Recorded key matches
        Store-->>Service: Identical fingerprint
    else Recorded key CHANGED
        Store-->>Service: Different fingerprint
        Service-->>Renderer: host-key-changed + error
        Note over Service,Server: Connection refused. No credentials are sent.
    end

    Service->>Server: Authentication (only after the host is verified)
    Server-->>Service: Connection established (ready)
    Service->>Server: client.shell({ term: 'xterm-256color', cols, rows })
    Server-->>Service: Interactive PTY stream open
    Service-->>Main: emit('status', 'connected')
    Main-->>Preload: webContents.send('ssh:status-change')
    Preload-->>Renderer: 'connected' status callback

    loop Active session
        User->>Renderer: Types in the terminal
        Renderer->>Preload: window.terminalAPI.sendData(keystroke)
        Preload->>Main: ipcRenderer.send('ssh:data', data)
        Main->>Service: sshService.sendData(data)
        Service->>Server: stream.write(data)
        Server-->>Service: stream.on('data', chunk)
        Service-->>Main: emit('data', chunk)
        Main-->>Preload: webContents.send('ssh:incoming-data', chunk)
        Preload-->>Renderer: incoming data callback
        Renderer->>Renderer: term.write(chunk)
    end
```

---

## 2. Module structure

| File | Responsibility |
| --- | --- |
| `src/main/main.js` | Electron lifecycle, `ipcMain` handlers, forwards `SshService` events to the window |
| `src/main/ssh-service.js` | `EventEmitter` wrapper over `ssh2`: host verification, connect, authenticate, allocate PTY, resize, teardown |
| `src/main/known-hosts.js` | OpenSSH-format fingerprinting and persistence of accepted host identities. Electron-free by design, so it is testable outside the app |
| `src/main/port-forwarder.js` | Local tunnels (`ssh -L`): a TCP server on `127.0.0.1` and one `direct-tcpip` channel per accepted connection, over the authenticated session. Validates renderer input and turns protocol failures into actionable messages. Takes the SSH client by injection, so it is testable without a server |
| `src/main/sftp-service.js` | File browsing and transfer over the SFTP subsystem, on the authenticated session: list, download, upload, mkdir, rename, delete. Validates remote paths from the renderer and turns protocol status codes into actionable messages; local paths arrive from the main process, never the renderer. Takes the SSH client by injection, so it is testable without a server |
| `src/main/local-files.js`, `src/main/file-names.js` | The local side of the dual pane: only sees folders the user authorized in a native dialog, checks every path again after resolving links, and blocks sensitive locations (`.ssh`, `AppData`, `.aws`, `.gnupg`...). Also the Windows filename rules applied to names coming from the server: reserved names (`CON`, `NUL`), `:` (NTFS alternate streams), trailing dot or space, control and bidi-override characters (`U+202E`) |
| `src/main/transfer-queue.js` | Upload and download queues on top of `SftpService`: whole folders, conflicts (overwrite, keep both, skip), cancellation and log |
| `src/main/security.js` | Window restrictions: no navigation, no new windows, no webview, no browser permissions. Validates the sender of every IPC message and the links sent to the system browser |
| `src/main/settings-store.js` | Terminal preferences: defaults, preset palettes, validation and persistence; also translates them into `xterm.js` options |
| `src/main/profile-store.js` | Saved connections, with the password encrypted by `safeStorage`. Validates renderer input and never returns the secret — the renderer sees `hasPassword` only. Takes the cipher by injection, so it is testable without Electron |
| `src/preload/preload.js` | The security boundary — exposes only `window.terminalAPI` via `contextBridge` |
| `src/renderer/index.html` | Connection form, tabs, terminal container, tunnels panel, files panel, preferences panel, host key confirmation and name entry dialogs |
| `src/renderer/renderer.js` | xterm.js setup, `FitAddon`, input capture, status handling |
| `src/renderer/sftp-panel.js` | The Files tab: local/remote dual pane, queues and log |
| `src/renderer/style.css` | Dark terminal styling |

---

## 3. Host identity verification

An SSH client that accepts whatever key the server presents is open to a
**man-in-the-middle** attack: anyone on the network path can impersonate the
server, collect the password and relay the session. SSH's encryption does not
prevent this on its own, because it guarantees that the channel is private, not
*who* the channel was established with.

The defence is the same one the OpenSSH client uses: compare the server's public
key against the one recorded on first connection.

### Fingerprints

A key is identified by a SHA-256 hash in base64 without padding — the format
OpenSSH has displayed since version 6.8:

```
SHA256:n0ThEr3alF1ng3rpr1ntJust4nExampl3Str1ng
```

The value is directly comparable with the output of, on the server:

```bash
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
```

The key algorithm (`ssh-ed25519`, `ssh-rsa`, `ecdsa-sha2-nistp256`) is read from
the blob itself: the SSH wire format (RFC 4253) begins with a 4-byte big-endian
integer giving the length of the algorithm name that follows.

### The three outcomes

Verification runs **during key exchange, before authentication**. No credentials
travel before it answers.

| Situation | Behaviour |
| --- | --- |
| Known host, key matches | Proceeds silently |
| Unknown host | Prompts the user, showing the algorithm and fingerprint (*trust on first use*) |
| Known host, key **changed** | **Refuses the connection.** Does not prompt |

The third case is deliberately inflexible. A changed key may be a legitimate
server reinstall, but it is also exactly what an attack produces, and there is no
way to tell the two apart at connection time. Offering an "accept anyway" button
would turn the protection into a warning people click through. For the legitimate
case, the recorded identity has to be removed deliberately, via
`forgetHost(host, port)`.

### Where identities live

In `known-hosts.json` inside the app's data directory
(`app.getPath('userData')`), with `0600` permissions. Writes are atomic — temp
file plus `rename` — so a failure mid-write cannot leave the store corrupted. An
unreadable JSON file does not block connecting: the store starts empty, which
makes the host unknown and requires confirmation.

Host names are normalized before becoming a key: lowercase, no trailing dot.
`Server.com.` and `server.com` are the same host — without this, connecting under
another spelling would make a changed key look like a "new host", needing a
single click, instead of raising the changed-key alert. Older files are migrated
on read; if two spellings hold different keys, the host is marked as a conflict
and every connection is refused until the identity is removed and confirmed
again.

### A `hostVerifier` trap worth knowing

`ssh2` calls the verifier like this:

```js
const ret = hostVerifier(key, verify);
if (ret !== undefined) verify(ret);
```

So if the function **returns** anything other than `undefined`, `ssh2` resolves
verification immediately with that value. Writing the callback as an expression
arrow would hand back the pending `Promise`, `ssh2` would call `verify(Promise)`,
and since a Promise is not `false` the host would be **accepted with no
verification at all**. The failure would be silent: no error, just the check
quietly ceasing to exist. That is why the callback uses a block body and returns
nothing.

---

## 4. Renderer isolation and CSP

Host verification guards against a fake server. This section covers the opposite
direction: keeping untrusted code from running inside the window itself.

The renderer has access to `window.terminalAPI.sendData()`. Arbitrary script
running there cannot reach Node — `contextIsolation` prevents that — but it can
reach the bridge, and therefore **type commands into the live SSH session**. The
surface that matters here is not the filesystem, it is the user's terminal.

Two measures close this off:

**Local assets, not a CDN.** `xterm.js` and `FitAddon` are loaded from
`node_modules` rather than a CDN. Fetching your own executable code over the
network with no integrity check is the same class of problem host verification
solves, just from the other side: a compromised CDN or an intercepted request
injects JavaScript straight into the renderer. As a side effect the app works
offline — which matters for an SSH client, since plenty of SSH-administered
servers sit on restricted networks.

**A restrictive Content Security Policy**, declared as a `<meta>` tag in
`index.html`:

```
default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline';
font-src 'self'; img-src 'self' data:
```

`default-src 'none'` denies everything by default and each directive grants the
minimum. The absence of `connect-src` is deliberate and follows directly from the
architecture: the renderer makes no network requests at all, because the SSH
socket lives in the main process.

The one loose grant is `'unsafe-inline'` in `style-src`, and it is required:
`xterm.js` creates two `<style>` elements at runtime, one for terminal dimensions
and one for the theme. Script-injected `<style>` elements are blocked by CSP
without that grant, and since the library creates them there is no way to use a
nonce. The exception permits inline CSS, not code execution — far less serious
than the equivalent in `script-src`.

> Electron logs a console warning when the renderer has no CSP. The warning notes
> that it stops appearing once the app is packaged, which is true — but it is only
> the warning that goes away, not the risk.

### The window only shows the app

CSP and `contextIsolation` protect the code *of* `index.html`. What was missing
was stopping **another document** from taking over the window: the preload
exposes `window.terminalAPI` to any page loaded in it. Before this fix, sending
the window to any `.html` file — dragging the file onto the window is enough —
gave that page all 21 bridge methods. Reproduced: the page sent a command into
the live SSH session and the server received it.

The defences live in `src/main/security.js` and apply to every `webContents` in
the app (`app.on('web-contents-created')`):

| Defence | Blocks |
| --- | --- |
| `will-navigate` / `will-redirect` cancelled | Links, `location.href`, forms and files dropped onto the window |
| `setWindowOpenHandler` → `deny` | `window.open` and `target` links, including xterm.js's default hyperlink handler |
| `will-attach-webview` cancelled | `<webview>`, already disabled by default |
| `setPermissionRequestHandler` → deny all | Camera, microphone, notifications, clipboard reads |
| IPC accepted only from the main frame at the app's URL (`event.senderFrame`) | Second layer: even if a foreign document reached the window, the bridge would ignore it |
| `sendToRenderer` checks the window's URL | Terminal output and tunnel events never go to another document |

These are items 5, 13, 14 and 17 of the
[Electron security checklist](https://www.electronjs.org/docs/latest/tutorial/security).

### Links in the terminal

The server can print hyperlinks (the OSC 8 sequence) whose visible text and
destination differ. xterm.js's default handler would open them in a window of the
app itself. Here a click goes to the main process, which:

1. accepts only `http:` and `https:` — `file:`, `javascript:` and protocols
   registered by other programs (`ms-msdt:`, `vscode:`...) are refused;
2. refuses URLs with embedded credentials (`https://bank.com@malicious.com`
   opens `malicious.com`);
3. shows the real URL in a native confirmation;
4. opens it in the system browser with `shell.openExternal`.

`npm run test:electron` opens the real app in a hidden window and repeats the
attacks: navigation, `location.replace`, `window.open` and permission requests.
Each one must fail.

---

## 5. Preferences panel

The **Options** tab customizes the terminal's appearance and behaviour: colour
palette (six presets, plus all 21 colours editable individually), font family,
size, weight, line height and letter spacing, cursor style and blink, and
behaviours such as scrollback, tab width and minimum contrast.

Changes apply live, to both the main terminal and a preview, and persist to
`settings.json` in the app's data directory.

### Validation at the boundary

Preferences leave the UI, go to disk, and come back feeding `xterm.js` options
directly. That makes them untrusted input along two paths: the file can be
hand-edited or corrupted, and an invalid value reaching `xterm.js` breaks
rendering.

So all validation lives in the main process, in `sanitize()`, not in the
renderer. Numbers are range-checked, enums checked against known lists, colours
against hexadecimal, and the font family against a restricted character set — it
ends up inside CSS, so `monospace; } body { display:none } .x {` cannot get
through. Anything unrecognised falls back to the default instead of propagating.

`save` returns the already-normalised version, and the UI adopts what came back
rather than what it sent. Typing 999999999 into scrollback makes the field show
1000.

### Two xterm.js details that shaped the code

**The `theme` object is replaced, not merged.** Sending a partial theme wipes the
colours left out, so `sanitize()` always completes all 21 keys from the base
palette before handing it over.

**Changing the font does not resize by itself.** Altering size, line height or
letter spacing changes how many columns and rows fit, but `fit()` has to be
called — and the remote PTY has to be told via `resize()`, or full-screen
programs keep drawing at the old dimensions. It is the same lesson as window
resizing, arriving by a different route.

The preview is created the first time the tab is opened, and the main terminal
only refits when you return to its tab: `xterm.js` measures incorrectly inside a
hidden container.

---

## 6. Local port forwarding (tunnels)

The **Túneis** tab does what `ssh -L` does: a port on this machine leads to a
destination the **server** can reach, through the SSH session that is already
open.

The typical case is a database that, correctly, is not exposed to the internet.
The PostgreSQL on a VPS listens only on `127.0.0.1` there, and the firewall
allows nothing but port 22. With a `5433 → 127.0.0.1:5432` tunnel, DBeaver or
`psql` on this machine connect to `127.0.0.1:5433` as if the database were
local:

```
This machine                                        Server
┌──────────────────────┐                         ┌───────────────────────────┐
│ psql / DBeaver       │                         │                           │
│   → 127.0.0.1:5433 ──┼── SSH session (port 22) ┼→ sshd → 127.0.0.1:5432    │
│   (tunnel listens)   │   all of it encrypted   │          (PostgreSQL)     │
└──────────────────────┘                         └───────────────────────────┘
```

The destination is resolved **from the server's point of view**: `127.0.0.1`
there is the server itself, and it can also be another machine on the server's
private network (the SSH server acting as a bastion).

### How it works

Each tunnel is a local TCP server (`net.createServer`). For every accepted
connection, `PortForwarder` opens a `direct-tcpip` channel (RFC 4254, section
7.2) on the existing session with `client.forwardOut()` and joins both sides
with `pipe()`. Eight pooled DBeaver connections are eight channels multiplexed
over one SSH connection, with no extra logins.

### Decisions

| Decision | Why |
| --- | --- |
| **Always** listens on `127.0.0.1`, with no UI option to change it | On `0.0.0.0`, any machine on the local network (café Wi-Fi, office LAN) could use the user's SSH session with no credentials at all. It is also OpenSSH's default |
| The renderer sends only local port, destination host and destination port | Validation and the bind address are decided in the main process. Even a compromised renderer cannot open a port to the network — the same reasoning as the CSP in section 4 |
| Tunnels only after authentication | The forwarder receives the client on `ready`: no tunnel ever uses a session whose host identity has not been verified |
| Session gone, tunnels gone | Disconnecting, a network error or the server ending the session closes every listener and connection. No port is left listening with no session behind it |
| One failed connection does not kill the tunnel | If the destination refuses (database stopped), only that socket closes, with the cause shown. The next attempt reuses the tunnel |
| `pipe()` in both directions | Backpressure: when one side is slow (a big `SELECT` to a slow client), the other is paused instead of buffering in memory |
| `allowHalfOpen: true` on the local server | A client that finishes sending (half-close) still needs to receive the reply. Without it Node closes both directions on the first FIN and the reply is lost — caught by the tests |
| Translated errors | `EADDRINUSE` becomes "port 5432 is already in use, try 5433"; protocol refusal codes become the likely cause (`AllowTcpForwarding` disabled, service down at the destination) |
| No traffic in logs | The UI only receives connection and byte counts. The traffic may carry database rows and passwords |

Tunnel events are not written to the terminal: with a live session, local text
in the middle of remote output would corrupt full-screen programs such as `vim`.
A counter on the tab shows how many tunnels are open.

### Tests

`test/port-forwarder.test.js` uses a fake SSH client whose `forwardOut` connects
straight to an echo server. It covers validation, 8 MiB passing through with a
matching sha256, 12 concurrent connections, data sent before the channel opens,
the port refusing connections on the machine's network interface, an isolated
channel failure, a busy port, and the port being released on close.

`test/port-forwarder.ssh.test.js` starts an in-memory SSH server (`ssh2.Server`)
and connects with the real `SshService` — handshake, host verification and
authentication included. It covers traffic over real `direct-tcpip` channels,
multiplexing, both protocol refusal codes, and tunnels closing when the
connection drops.

To check by hand against a real server:

```bash
psql -h 127.0.0.1 -p 5433 -U <user> <database>
netstat -an | findstr 5433      # Windows: must show 127.0.0.1:5433, never 0.0.0.0:5433
```

---

## 7. Files (SFTP)

The **Files** tab browses and transfers files on the server over the SFTP
subsystem, on the **same SSH session** as the terminal: no second login, no
extra port. The layout follows clients such as Bitvise: two panes side by side,
plus sub-tabs for the queues and the log.

```
┌ Browse │ Upload queue │ Download queue │ Log ┐
├──────────────────────────┬──────────────────────────┤
│ Local files      Filter: │ Remote files     Filter: │
│ ← → ↑ ■ ⟳ ⌂ + ⇡ [path]   │ ← → ↑ ■ ⟳ ⌂ + ⇣ [path]   │
│ Name  Size  Type  Mod.   │ Name  Size  Type  Perm.  │
│ ...                      │ ...                      │
│ 4 items · 1 selected     │ 7 items                  │
└──────────────────────────┴──────────────────────────┘
```

- **Browse:** back/forward, up, stop, refresh, home, new folder and an editable
  path in each pane. Sortable columns (folders always first), wildcard filter
  (`*.log`, `rep?rt`), type by extension, local attributes (R/H) and remote
  permissions (`drwxr-xr-x`). A draggable splitter between the panes.
- **Transfer:** double-click or Enter on a file, the ⇡/⇣ toolbar button,
  Ctrl+Enter, or drag items from one pane to the other — including onto a
  specific folder. Folders go whole.
- **Selection and keyboard:** Ctrl/Shift+click, Ctrl+A, arrows, Enter,
  Backspace or Alt+↑ (up), Alt+←/→ (history), F2 (rename), F5 (refresh), F7
  (new folder), Del (delete), Tab (other pane). Right-click context menu.
- **Queues:** name, destination, size, progress, speed with time left and
  status; cancel one item or everything pending, clear finished. The count
  shows on the sub-tab and on the Files tab.
- **Log:** every transfer, conflict, skipped item and error, timestamped.
  Unseen errors show as a count on the sub-tab.

### Where the trust boundary sits

A local pane means the renderer has to talk about local paths — which the first
version avoided entirely. The rule is now: **the renderer may name local paths,
but the main process only accepts those inside a folder the user authorized in
a native dialog.**

- **Authorized folders.** "Open folder..." opens the system picker; the chosen
  folder becomes a root, saved in `local-roots.json`. There is no way to
  authorize a folder through the bridge: the renderer can only ask for the
  dialog or **remove** an authorization. The drive root and sensitive locations
  cannot be authorized.
- **Containment checked twice:** on the path as written and again after
  `realpath`. A link or junction inside the authorized folder that points out of
  it is refused — and folder uploads do not follow links at all.
- **Protected locations** stay blocked even inside an authorized folder:
  `.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`, `AppData`, `.git-credentials`,
  `.netrc`, `.pgpass`, `.npmrc`, `.pypirc`, system folders.
- **Names coming from the server** are treated as hostile (the CVE-2019-6111
  class, where the server chooses the name of the file written on the client):
  separators, `..`, Windows reserved names, `:`, trailing dot or space, control
  and bidi-override characters. The UI shows those entries with a warning and
  the invisible character made visible (`invoice⟨U+202E⟩fdp.exe`); the queue
  refuses them even when asked directly through the bridge; and the final
  destination is checked a second time before anything is written.
- **Deleting** always asks for a native confirmation listing the paths. Locally
  it goes to the Recycle Bin (`shell.trashItem`); the authorized folder itself
  cannot be deleted or renamed.
- "Download as..." and "Upload from another folder..." remain available through
  native dialogs, for files outside the authorized folders.

`test/sftp-ui.electron.js` does exactly what a compromised renderer would — calls
the bridge directly with `/etc`, the folder above the authorized one, `.ssh` and
`CON` — and checks that nothing gets through.

### Decisions

| Decision | Why |
| --- | --- |
| **Always** listens on `127.0.0.1`, with no UI option to change it | On `0.0.0.0`, any machine on the local network (café Wi-Fi, office LAN) could use the user's SSH session with no credentials at all. It is also OpenSSH's default |
| The renderer sends only local port, destination host and destination port | Validation and the bind address are decided in the main process. Even a compromised renderer cannot open a port to the network — the same reasoning as the CSP in section 4 |
| Tunnels only after authentication | The forwarder receives the client on `ready`: no tunnel ever uses a session whose host identity has not been verified |
| Session gone, tunnels gone | Disconnecting, a network error or the server ending the session closes every listener and connection. No port is left listening with no session behind it |
| One failed connection does not kill the tunnel | If the destination refuses (database stopped), only that socket closes, with the cause shown. The next attempt reuses the tunnel |
| `pipe()` in both directions | Backpressure: when one side is slow (a big `SELECT` to a slow client), the other is paused instead of buffering in memory |
| `allowHalfOpen: true` on the local server | A client that finishes sending (half-close) still needs to receive the reply. Without it Node closes both directions on the first FIN and the reply is lost — caught by the tests |
| Translated errors | `EADDRINUSE` becomes "port 5432 is already in use, try 5433"; protocol refusal codes become the likely cause (`AllowTcpForwarding` disabled, service down at the destination) |
| No traffic in logs | The UI only receives connection and byte counts. The traffic may carry database rows and passwords |

Tunnel events are not written to the terminal: with a live session, local text
in the middle of remote output would corrupt full-screen programs such as `vim`.
A counter on the tab shows how many tunnels are open.

### Tests

`test/port-forwarder.test.js` uses a fake SSH client whose `forwardOut` connects
straight to an echo server. It covers validation, 8 MiB passing through with a
matching sha256, 12 concurrent connections, data sent before the channel opens,
the port refusing connections on the machine's network interface, an isolated
channel failure, a busy port, and the port being released on close.

`test/port-forwarder.ssh.test.js` starts an in-memory SSH server (`ssh2.Server`)
and connects with the real `SshService` — handshake, host verification and
authentication included. It covers traffic over real `direct-tcpip` channels,
multiplexing, both protocol refusal codes, and tunnels closing when the
connection drops.

To check by hand against a real server:

```bash
psql -h 127.0.0.1 -p 5433 -U <user> <database>
netstat -an | findstr 5433      # Windows: must show 127.0.0.1:5433, never 0.0.0.0:5433
```

---

## 7. Files (SFTP)

The **Files** tab browses and transfers files on the server over the SFTP
subsystem, on the **same SSH session** as the terminal: no second login, no
extra port.

The channel is opened on demand, on the first operation, and closed with the
session. You can list, enter directories, download, upload, create a directory,
rename and delete.

```
This machine                                        Server
┌──────────────────────┐                         ┌───────────────────────────┐
│ Files tab            │                         │                           │
│  SFTP channel ───────┼── SSH session (port 22) ┼→ sshd → subsystem sftp    │
│  shell channel ──────┤   the same connection   ┼→ sshd → shell PTY         │
└──────────────────────┘                         └───────────────────────────┘
```

### Where the trust boundary sits

The rule that organises the module: **remote paths come from the renderer and
are validated; local paths never come from the renderer.**

A download's destination and an upload's source come from native dialogs
(`dialog.showSaveDialog` and `dialog.showOpenDialog`) in the main process. The
renderer does not choose, does not suggest and never sees a local path. So a
compromised renderer — the scenario from section 4 — cannot read or write
arbitrary files on this machine: it can only ask, and the user decides, in a
system window.

### Decisions

| Decision | Why |
| --- | --- |
| Local paths only inside a folder authorized via native dialog | This is what stops a compromised renderer from exfiltrating `~/.ssh/id_rsa` or overwriting a local file. Choosing the folder is always the user's call, in a window the app does not draw |
| Conflicts ask in a native dialog | Overwrite, keep both (`name (1).ext`), skip or cancel the batch, with "do the same for the rest". Dialogs are serialized: two transfers never stack questions |
| A summary before large batches | A folder with over 200 files, or with items that will be skipped, shows the count, size and reasons before starting |
| Queue runs 2 transfers at a time | Under the service's limit of 4, leaving channel room to list and browse while the queue runs |
| An item name is a **name**, not a path | `mkdir` and `rename` reject `/`, `.` and `..`. Without that, "rename to `../../etc/passwd`" would escape the directory on screen. Only navigation changes directory, and always via the path the server returned |
| Downloads write to `.part` and are renamed at the end | With the size checked **on disk**, not against the count of bytes read. An interrupted download leaves no truncated file under the final name, and destroys no previous file in that spot |
| Uploads are exclusive by default (`wx`) | No race between checking and writing. If the file exists, the main process asks in a native dialog and only then re-sends with `w` |
| A failed upload leaves no remains | The remote file is removed — except when the failure was "already exists", in which case the file belongs to someone else and is left alone |
| Deleting a directory requires it to be empty | An accidental recursive delete is irreversible. Every delete also goes through a native confirmation showing the full path — the app does not rely on the UI having asked |
| Confirmation in the main process, not the UI | Same reason as the link dialog in section 4: the main process shows what will actually happen, not what the renderer claims |
| A symlink shows its **target's** type | A link to a directory needs to be navigable. The `stat` is resolved for up to 500 entries per listing; a broken link shows as "other" instead of breaking the view |
| Listings capped at 5000 entries | A directory with millions of files would freeze the UI. The cut is reported on screen |
| At most 4 concurrent transfers | Keeps the channel usable and the progress readable |
| Progress capped at 4 updates per second | A large transfer fires thousands of events per second; same reasoning as the tunnel counters |
| Translated messages | Protocol status codes become a likely cause: `NO_SUCH_FILE` becomes "the path does not exist", and a server without the subsystem points at `Subsystem sftp` in `sshd_config` |

### An `ssh2` `WriteStream` trap worth knowing

A transfer can only be called complete once the **destination** has really
closed. The obvious route — waiting for `finish`, or checking
`writableFinished` — does not work here: `ssh2`'s `WriteStream` is created with
`emitClose: false` and calls `destroy()` inside `_final`, **before** the
callback, which suppresses the `finish` event entirely. At `close`,
`writableFinished` is always `false`, and a normal end is indistinguishable from
a cancellation.

In exchange, it only emits `close` once the server has confirmed the remote file
was closed; on failure, `error` arrives instead. Hence the criterion used: the
source ended (`end`), the destination closed cleanly (`close`) and no
cancellation was requested — and the caller is what verifies the content arrived
whole, comparing bytes against the expected size. This was exactly what made
every upload end as "transfer interrupted" even though the file arrived intact.

### Tests

`test/sftp.test.js` runs in plain Node, with no server: path and name validation
(13 rejected name cases, directory traversal included), status-code translation,
the transfer limit, and the guarantee that validation happens **before** the
SFTP channel is opened.

`test/sftp.ssh.test.js` starts an in-memory SSH server (`ssh2.Server`) with an
SFTP subsystem backed by a real temporary directory — a genuine server,
implementing the protocol requests over `fs`, not a stub of calls. It connects
with the real `SshService` and covers listing, symlinks, create, rename and
delete, 3 MiB each way with sha256 verified, 4 concurrent transfers,
cancellation leaving no half-written file, a permission refusal from the server,
a server without the subsystem, and the connection dropping mid-transfer.

`test/local-files.test.js` covers the name rules (7 valid, 18 hostile) and the
authorized folders over real directories: persistence, refusing the drive root
and `.ssh`, a junction pointing outside, a path with `..`, folder uploads that do
not follow links, and download destinations with hostile names.

`test/transfer-queue.ssh.test.js` runs the queue against the test server: file
and folder downloads, a **malicious** server listing `CON`, `a:b`, `..\x` and
`U+202E` (nothing is written outside the folder), all four conflict outcomes in
both directions, a folder upload skipping a junction and `.ssh`, the concurrency
limit, cancelling 48 MiB mid-transfer, and the session dropping.

`test/sftp-ui.electron.js` opens the real app in Electron, with native dialogs
swapped for scripted answers, connects through the form to the test server and
uses the tab like a person: authorizes the folder, browses, filters, sorts,
uploads with the button, downloads by double-click, drags a remote folder onto a
local one, checks the queues and log, creates and renames with F7/F2, deletes
from the context menu and disconnects. With `SHOTS=dir` it saves a screenshot of
each step.

The main defenses were checked by mutation: turning off the name check in the
queue, the post-`realpath` containment or the destination check makes a test
fail.

---

## 8. Saved connections

The **Profile** dropdown in the connection bar stores host, port, username
and, optionally, the password. Picking a profile fills the fields; connecting
with a stored password sends nothing but the profile's id.

### Where the password lives

`safeStorage` encrypts it with a key held by the operating system: DPAPI on
Windows, Keychain on macOS, the session keyring on Linux. The key belongs to
the OS user, so `profiles.json` copied to another machine decrypts to nothing.

What that buys, stated honestly: it protects against someone reading the disk
or the file. It does **not** protect against code already running as that same
user — such a process can ask the OS to decrypt, exactly as the app does. The
guarantee is the same one an unencrypted `~/.ssh` key gives you, no more.

### The rule the module is built around

**The password never leaves the main process.** `profiles:list` returns
`hasPassword: true | false` and nothing else about the secret, not even the
ciphertext. To connect with a stored password the renderer sends the profile
id; `main.js` looks up host, port, username and password and hands them to
`SshService`.

That is what stops a compromised renderer from pointing a saved profile at
another server and harvesting the password on the way: it chooses *which*
profile to use, never where that profile points. The renderer test drives the
connect button and asserts that nothing resembling a password crosses the
bridge.

### Decisions

| Decision | Why |
| --- | --- |
| The renderer gets `hasPassword`, never the secret | Also not the ciphertext: handing over an encrypted blob would let a compromised renderer exfiltrate it and attack it offline, at leisure |
| Connecting by profile ignores the renderer's host and username | Otherwise "connect with profile X, but to my server" would be a valid request, and the stored password would walk straight into it |
| No keyring, no stored passwords | Without one, Chromium falls back to a backend called `basic_text` that scrambles with a fixed, published key. Storing an SSH password there would be storing it in the clear while the UI claimed otherwise, so the checkbox is disabled and the reason is shown |
| Changing host, port or username drops the stored password | The password belonged to that destination. Keeping it would mean sending it to a server that never received it |
| Unchecking "save password" erases the secret | Not merely "stops updating it" — the stored value is cleared on the next save |
| A secret that fails to decrypt disappears quietly | A file from another machine or another OS user cannot be read. The profile survives and asks for the password instead of the app failing with nothing to act on |
| The whole profile object is rebuilt from validated fields | A `secret` sent by the renderer alongside the rest is dropped on the floor, along with any other extra field |
| `shouldReEncrypt` is honoured | When the OS rotates its key, `safeStorage` says so and the secret is rewritten |

The file is `profiles.json` in the app's data directory, written atomically
with mode `0600`, like the host identities and the preferences.

---

## 9. Running it

Requires Node.js 18+.

```bash
git clone https://github.com/GabRfg/ssh-terminal-prototype
cd ssh-terminal-prototype
npm install
npm start
```

```bash
npm test               # host, preferences, security, tunnels, SFTP, authorized folders and queues (real in-memory SSH)
npm run test:electron  # real app: window restrictions and the Files tab end to end
```

Fill in host, port, username and password, then click **Connect**. On the first
connection to a server, confirm the fingerprint in the dialog. Test against a
local container or a VM you own.

### If `npm start` fails with "Electron failed to install correctly"

From npm 11.20 on, install scripts are blocked by default and need per-package
approval. The `electron` npm package is only a stub — the real binary is fetched
by a `postinstall`. With that script blocked, `npm install` **succeeds**
(`exit 0`, `info ok`) without downloading anything, and the failure surfaces only
at `npm start`.

```bash
npm install-scripts approve electron
rm -rf node_modules/electron        # Windows: Remove-Item -Recurse -Force node_modules\electron
npm install
```

Removing the folder is necessary: approving does not re-run the script for an
already-installed package, because npm considers the tree satisfied and does
nothing.

The other two blocked scripts, from `ssh2` and `cpu-features`, can stay blocked.
They exist to compile `cpu-features`, which is optional.

---

## 10. Known limitations

Documented deliberately — this is a prototype, and these are the gaps between it
and a real client:

- **No passphrase support** for encrypted private keys: the `passphrase` option
  is not wired through to `ssh2` yet.
- **Credentials stay in memory** in the main process for the lifetime of the
  connection (`ssh2` keeps its config). In the renderer, the password field is
  cleared as soon as the session opens.
- **Tunnels accept any program on this machine**, just like `ssh -L`. That
  includes the browser: when forwarding a web UI (a Proxmox panel, say), a
  malicious site open in the browser can try to reach it via `127.0.0.1` (DNS
  rebinding). Close the tunnel when you are not using it.
- **`cpu-features` is not compiled.** It is an optional native dependency of
  `ssh2` and needs `node-gyp`. `ssh2` works without it, falling back to its pure
  JavaScript path.
- **No terminal tabs and no session persistence beyond profiles.** Saved
  connections keep host, port, username and password; tunnels and the open
  session are not restored, and only one session runs at a time.
- **Password authentication only.** Private keys, passphrases, SSH agents and
  `keyboard-interactive` (so, 2FA) are not wired up yet, which means a server
  requiring 2FA cannot be reached at all.
- **SFTP transfers do not resume.** The queue moves whole folders, but an
  interrupted transfer starts over; direct remote editing and folder sync are
  not implemented. Deleting a remote directory requires it to be empty, by
  design.
- **Dragging from Explorer** onto the remote pane is not accepted: files outside
  the authorized folders come in through "Upload from another folder...".
- **Local forwarding only.** Remote (`ssh -R`) and dynamic/SOCKS (`ssh -D`)
  forwarding are not implemented.
- **Partial test coverage.** In plain Node, `npm test` covers host identity
  verification, preference validation, the security rules, tunnels, SFTP
  (including a genuine disk-backed SFTP server), the authorized folders and the
  queues, the profile store and the saved-connections UI in the renderer.
  `npm run test:electron` covers the window restrictions and the Files tab in
  the real app. The rest of the UI is verified by hand.

---

## 11. Things I learned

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

---

## 12. Built with

[Electron](https://www.electronjs.org/) ·
[ssh2](https://github.com/mscdex/ssh2) ·
[xterm.js](https://xtermjs.org/)

## License

MIT
