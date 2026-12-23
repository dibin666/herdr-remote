# Herdr Remote protocol

The code is the specification: every message, constant and sanitizer lives in
[`packages/relay/src/protocol/`](../packages/relay/src/protocol/), which the
relay, the host connector (`herdr-remote-relay/protocol`) and the web app
(`@protocol/*`) all build against. This page explains the design; where it and
the code disagree, the code wins.

Protocol version `1` has two WebSocket roles. The host connector is the only
component that can see Herdr credentials or the local socket. Browsers never
receive the socket path.

## Host connection

The host connects to `/ws/host` and sends:

```json
{
  "type": "host_hello",
  "protocol": 1,
  "hostId": "host-example",
  "token": "...",
  "password": "...",
  "hostname": "workstation",
  "platform": "linux",
  "arch": "x64",
  "version": "0.2.31",
  "capabilities": ["host_handoff", "idle_heartbeat"],
  "herdrPrefixKeys": ["ctrl+space", "ctrl+s"],
  "terminalPalette": {
    "background": "#222226",
    "foreground": "#ffffff",
    "cursor": "#ffffff",
    "ansi": { "black": "#2e3436", "red": "#cc0000", "...": "16 slots" }
  },
  "terminalFont": {
    "family": "JetBrainsMono Nerd Font",
    "sizePx": 12,
    "source": "gnome-terminal",
    "faces": [
      { "style": "regular", "format": "truetype", "bytes": 2469104, "sha256": "0ec29a68..." }
    ]
  }
}
```

Two different secrets, with two different jobs:

- `password` is the relay's shared password (`RELAY_PASSWORD`), and decides who
  may **join** the relay at all. A relay started without one is public and
  accepts any workstation; `password` is then ignored.
- `token` is generated on the workstation and decides who may act **as this
  workstation**. The relay stores only its SHA-256 hash. The first connection
  for a given `hostId` enrols it; later connections must present the same token
  or are rejected with `host_auth_failed`.

That split is what makes a public relay safe to share: joining is open, but each
workstation remains reachable only by whoever holds its host token.

`version` is the herdr-remote release the connector runs; connectors before
0.2.31 leave it out. The relay keeps it only if it is release-shaped and reports
it to windows as `hostVersion` and to the status endpoints as each host's
`version` — see [Update status](#update-status-update_status).

`herdrPrefixKeys` lists the keys that put the workstation's Herdr into prefix
mode (`keys.prefix` in its `config.toml`, which may be one key or several). The
browser needs them because whatever is typed after a prefix key is a Herdr
command, not text, and predictive echo must not draw it. The connector reads
the file Herdr reads — `HERDR_CONFIG_PATH`, else `herdr/config.toml` in the
same config home as the socket — on every connection, and reports `["ctrl+b"]`,
Herdr's own default, when the file, the key or every entry is missing or
unreadable. Each entry is a Herdr key combo, lowercase and without spaces
(`ctrl+space`, `alt+a`, `f12`), at most 32 characters of printable ASCII; the
list holds at most 8 distinct entries. The relay applies the same rules to
what it receives, drops entries that break them, and leaves the field out
when nothing is left. Connectors that predate it send no field.

The relay responds with `host_ready` and an optional `clientCount`. It also
sends `client_count` whenever the number of attached browser windows changes.
Windows connectors that can open administrator terminal tabs advertise `admin_tabs`.
They may also report `shellProfile: "git-bash"` when the connector started from
Git Bash; the browser detects CMD and PowerShell prompts from terminal output.
The host sends full `heartbeat` JSON messages containing load and PTY metadata only
while `clientCount > 0`; when no browser is attached it pauses business telemetry while
maintaining a low-frequency transport keepalive (minimal idle heartbeat alongside WebSocket
ping/pong watchdog probes) so reverse proxies keep the connection active and the relay
refreshes host liveness. The relay sends `session_start`, `session_stop`,
`resize`, and backpressure hints (`session_pause`, `session_resume`) back to
the host so slow browser links pause PTY reads before overflowing buffers.

A host advertising `host_handoff` may temporarily disconnect without dropping
already-authorized browser sockets. The relay sends `host_reconnecting`, keeps
them for the configured grace period, and — once the host authenticates again —
starts a fresh session for each window it held, one `session_start` per window.
`session_restarted` tells each browser to clear the old terminal buffer before
rendering its new PTY. Clients without the capability fall back to the original
close-and-reconnect behavior.

### Terminal colors

A PTY carries color *indices*, not colors: whoever renders the stream decides
what "red" and "the default background" look like. Left alone, a browser would
show the same Herdr session in its own palette, which is why the workstation
reports its terminal's colors.

The host asks its own terminal at start-up with the standard queries — OSC 10
(foreground), OSC 11 (background), OSC 12 (cursor) and OSC 4 for each of the
sixteen ANSI slots — and puts the answers in `terminalPalette`. The capture
happens in whichever start path still has a terminal attached and is passed to
the (usually detached) connector in `HERDR_TERM_PALETTE_JSON`; the last known
palette is also remembered in the state file, so a later start from a service
manager still knows what the workstation looks like.

`terminalPalette` is optional and every field in it is optional: a terminal
that reports its ANSI ramp but not its default background still contributes
what it knows. Started from a focused, interactive terminal the probe reaches
the emulator itself and returns the full set; started where a multiplexer
answers on the emulator's behalf it may return only the sixteen ANSI colors.
A host with no terminal to ask at all sends `null`, and the browser then keeps
its own defaults — no side of this protocol ever invents a color. The relay validates the palette
(plain `#rrggbb` only, and an all-or-nothing set of sixteen ANSI slots) before
forwarding it, because it ends up in a browser's renderer options.

### Terminal font

No escape sequence that mainstream emulators answer reports the font, so the
host identifies its terminal — the nearest emulator among its ancestor
processes, else the variables emulators export (`GNOME_TERMINAL_SCREEN`,
`KITTY_WINDOW_ID`, `TERM_PROGRAM`, …) — and reads that terminal's own
settings: GSettings for GNOME Terminal, Ptyxis and Tilix; the config files of
Konsole, xfce4-terminal, kitty, Alacritty, Ghostty, foot and VS Code; `wezterm
ls-fonts`; the binary preference files of iTerm2 and Terminal.app (whose font
is an archived NSFont); and, for xterm and urxvt, the emulator's own command
line (`-fa`/`-fs`/`-fn`/`-xrm`) over the X resource database. An xterm drawing
with a bitmap core font reports nothing, since no browser can load one. Inside
a Herdr 0.9.2+ pane `TERM_PROGRAM` reads `herdr` and Herdr has removed the
outer terminal's session markers, so a start from there relies on what Herdr
leaves: `ITERM_PROFILE`, `KITTY_PID`, `WT_PROFILE_ID` and, on macOS, the app's
`__CFBundleIdentifier`. Like the palette, the answer is captured where
the terminal is still known, handed down in `HERDR_TERM_FONT_JSON`, and
remembered in the state file. An unknown terminal yields `null`; the browser
then keeps its own monospace stack.

`terminalFont` carries the `family`, the size in CSS pixels (`sizePx`,
converted from the terminal's points at 96/72), the terminal it came from
(`source`), and up to four `faces` — `regular`, `bold`, `italic`, `boldItalic`
— that fontconfig (or, on a stock macOS, a scan of the font folders) resolves
to standalone TTF/OTF files of at most 16 MB. Apple's system fonts (anything
under `/System` or inside an app bundle) are never offered: they are licensed
for Apple devices, which have them already. File paths never leave the host;
a face is known to the other side only by its SHA-256. The relay drops a family
name containing quotes, commas, semicolons, braces or control characters,
because it is placed in a CSS `font-family` list.

A browser that lacks the family asks its user, then pulls the files a slice at
a time so a font never queues ahead of terminal output:

```json
{ "type": "host_font_chunk_request", "sha256": "0ec29a68...", "index": 0 }
```

The relay forwards only hashes the workstation announced, at most four
outstanding slices per window, and the host answers the requesting window
alone:

```json
{ "type": "host_font_chunk", "sha256": "0ec29a68...", "index": 0, "total": 10, "dataBase64": "..." }
```

A slice is 256 KiB of the file. If the file changed since it was announced the
host answers `error` with `host_font_unavailable` instead. A browser sends
`host_font_refresh` to have the host read the terminal settings again; the host
replies with `terminal_font`, which the relay stores and forwards to every
window of that workstation.

#### Large fonts, cut to size

A CJK face is 16–20 MB and often lives in a collection (`.ttc`) no browser can
load, so `terminalFont.subsets` offers it differently:

```json
"subsets": [{ "family": "Noto Sans CJK SC", "style": "regular", "scope": "cjk", "sha256": "e57be2af..." }]
```

`scope: "cjk"` is the face fontconfig falls back to for Hanzi under the
terminal's family; `scope: "all"` is the family itself when it is too large to
send whole. The browser asks for the characters it needs and the host cuts them
out with HarfBuzz's subsetter (`harfbuzzjs`), a few milliseconds per request:

```json
{ "type": "host_font_subset_request", "sha256": "e57be2af...", "text": "龘靐", "requestId": "k3j9x2" }
```

The first request after the user agrees carries the 3,755 first-level GB 2312
Hanzi plus CJK punctuation (about 1.7 MB cut); later ones carry only characters
the terminal has drawn and this device does not hold. The answer is
`host_font_subset_ready` with `subsetSha` and `bytes`; a cut of at most one
slice carries `dataBase64` inline, a larger one is pulled with
`host_font_chunk_request` by `subsetSha` — which the relay allows only for the
window that asked. The browser registers each cut as a FontFace limited to its
characters by `unicode-range` and keeps it in IndexedDB. The relay accepts only
announced sources, at most four requests in flight per window, and `text` up to
32 KiB.

## Browser connection

The browser connects to `/ws/client` and sends `hello` with either a one-time
`pairCode` or a previously issued device `token`:

```json
{
  "type": "hello",
  "protocol": 1,
  "pairCode": "AB12XYZ",
  "clientId": "phone-1",
  "cols": 80,
  "rows": 24,
  "capabilities": ["host_handoff"]
}
```

The relay responds with `paired` when a new device token was issued, followed
by `ready`. `ready` carries the workstation's `terminalPalette` and
`terminalFont` (each possibly `null`),
delivered before the first PTY byte so the terminal is painted in the host's
colors from its first frame instead of repainting mid-session, and `clientCount`,
the number of windows now sharing this terminal. It also carries the host's
`platform` and optional `shellProfile` so the browser can select platform-
specific shell controls, and `hostVersion`, the host's herdr-remote release or
`null` when its connector is too old to say. `session_restarted` repeats it,
since a host that comes back may have been updated. Both also carry
`herdrPrefixKeys` (the sanitized list above) when the host sent one; a window
without it assumes `["ctrl+b"]`.

JSON frames carry control messages. Binary frames carry raw terminal input from
any attached window, or raw ANSI output from the host. The relay adds a small
internal routing header only on the host-side binary hop and removes it before
forwarding bytes to the browser.

There are two framing formats on the host-relay hop:

1. **Format v1 (legacy)**:
   - Layout: `4-byte uint32BE headerLength` + `UTF-8 JSON header` + `raw payload`.
   - The JSON header contains routing fields: `{"type":"output"|"input","streamId":"..."}`.
   - Because `headerLength` is bounded by `MAX_HEADER_BYTES = 8192`, its first byte is always `0x00`.

2. **Format v2 (compact binary framing)**:
   - Layout: `1-byte magic (0xFF)` + `1-byte type` + `2-byte uint16BE streamIndex` + `raw payload` (4-byte fixed header).
   - `type` is numeric: `0 = output`, `1 = input`.
   - `streamIndex` is an unsigned 16-bit integer scoped per host.
   - Unambiguous discrimination: the first byte of a v2 frame is always `0xFF`, whereas a v1 frame's first byte is always `0x00`.

**Capability negotiation & compatibility**:
- The host connector declares the `"binary_frame_v2"` capability in its `host_hello` message.
- If declared, the relay allocates a per-host unique `streamIndex` (0–65535) and sends it in the `session_start` control message. Both sides then exclusively communicate using v2 binary frames for that host.
- If not declared (or when communicating with older hosts), the relay continues to speak format v1, maintaining full backwards compatibility.

**Motivation**:
Because the relay already enables WebSocket `permessage-deflate`, repeated JSON headers in v1 frames were already compressed down to negligible bandwidth. The real benefit of v2 is saving CPU: eliminating per-frame `JSON.stringify` / `JSON.parse` and string allocations under intense terminal throughput.

### One terminal per window

Every window paired to a workstation gets a PTY of its own:

- each window that attaches starts its own session; the relay allocates a
  `streamId` per window and sends one `session_start` carrying that window's own
  geometry, floored at 20×6 so a program always has something to draw in;
- output is *routed*, not broadcast. The relay keeps a `streamId` → window map
  and hands each host frame to the single window that owns it. Nothing is
  replayed to a window joining later, because a late window is not joining
  anything: it starts a fresh Herdr client, which paints its own first frame;
- input from a window is stamped with that window's `streamId`. There is no
  control lease and no read-only role — pairing is the permission boundary, and
  past it every window types into its own terminal;
- geometry is per window. A `resize` is forwarded straight through to that
  window's stream, so a phone reporting 40 columns no longer shrinks the laptop
  looking at the same workstation;
- closing a window stops only its own PTY. The other windows are untouched.

This is what Herdr 0.9.0 made possible. Before it, a Herdr server broadcast one
view — one focused workspace, tab and pane — to every attached client, so two
PTYs would only have produced two identical mirrors at two different sizes;
collapsing them into one shared stream was the honest thing to do. Herdr 0.9.0
moved the terminal UI into each client, and a client now carries its own focused
tab and its own tab geometry. One PTY per window is what turns that into two
windows that can genuinely look at different work.

Herdr 0.9.1 is what made the model behave rather than merely exist: window
titles follow each client's own view instead of another client's selection,
activating a machine in the background no longer resizes somebody else's
focused pane, and a large paste no longer disconnects the client — which is the
path an image takes from a phone. 0.9.2 stopped a tap on a pane from sending a
stray Escape and stopped mouse reports split across reads from leaking into the
shell, but broke Escape followed by a key, which is how a browser sends Alt+B,
Alt+F and Alt+Backspace; 0.9.3 mends it. A browser answers Herdr's colour
queries across a relay, and before 0.9.4 a reply that arrived late or in pieces
leaked into the focused pane as text or left the client waiting with typing
frozen; 0.9.4 also starts a new tab or split at its own size rather than one
borrowed from another pane. The minimum this project supports is 0.9.5: a
blocked agent is what a phone gets alerted for, and before 0.9.5 a Claude Code
question in a named session never showed as blocked.

Each PTY's outer terminal is the browser's xterm.js, not the terminal that
started herdr-remote, so the host connector strips the variables that name an
outer terminal (`TERM_PROGRAM`, `KITTY_WINDOW_ID`, `WT_SESSION`, `TMUX`, …)
before it starts a Herdr client — the same list Herdr strips from its own
panes. From 0.9.2 on a Herdr client reads them to decide whether it may hand
images to its terminal as local files; a client that believed it was drawing
in Ghostty would send the browser file paths instead of pixels. With
`kitty_graphics = true` under `[experimental]` in Herdr's config, Herdr
forwards pane images to the browser as Kitty graphics: pixels sent inline,
then placed at absolute cell positions. xterm.js has no hook for APC
sequences, so the web client renames each graphics command's introducer to a
private OSC before the bytes reach xterm, and draws the images on a canvas
above the text. It answers Herdr's cell-size query (`CSI 16 t`) too, which
Herdr needs to size images in cells without stretching them. A click or tap
on a drawn image opens it full screen — mouse wheel and pinch zoom, a drag to
pan, and the dimmed backdrop, the corner button or Escape to close — so a
portrait shot squeezed into a few columns is still readable. Images Herdr
hands over as files on the host (`t=f`, `t=t`, `t=s`) cannot be read from a
browser and are ignored.

One caveat inherited from Herdr: when two windows sit on the *same* tab, that
tab is sized by whichever client interacted with it last. Independent sizing
follows from looking at different tabs, and no relay-side behavior can change
that.

`claim_control` and `release_control` remain answered — with a grant and a
`control_state` respectively — so clients built against protocol 1 keep working,
but they no longer move anything.

### Links clicked in a window

Herdr opens a Ctrl-clicked web link from the client that saw the click, by
running `xdg-open` (Linux) or `open` (macOS) from that client's `PATH`. A
window's client runs on the workstation, so on its own Herdr would open the
link on the workstation's desktop — and in the browser the same press was also
reported to the PTY while the page opened the link itself, once everywhere.

Two layers fix that, each sufficient on its own where the other cannot reach.
The browser watches the pointer before xterm does: a Ctrl/Cmd-click that lands
on a link the terminal can open is opened there and the press never reaches
the PTY at all, so Herdr has nothing to forward. For whatever the click layer
cannot recognise — a scheme outside its list, a link xterm did not detect —
the press still reaches the workstation, where on Linux and macOS the host
connector starts each window's client with a `PATH` that finds two stand-ins
first, in `tool-shims/` under its state directory, and with the window's
stream in `HERDR_REMOTE_TOOL_STREAM`. A stand-in runs
`herdr-remote open-link`, which hands a lone `http`/`https` link to the
connector over `tools.sock` (mode `0600`, same directory), and the connector
sends it to the relay:

```json
{ "type": "open_link", "clientId": "session-…", "url": "https://example.com/pull/7" }
```

The relay drops anything that is not an `http` or `https` URL of at most 8,192
characters and passes the rest to the window behind that stream only, as
`{ "type": "open_link", "url": "…" }`. The browser opens it in a new tab with
`noopener,noreferrer`. It arrives a round trip after the click, inside the few
seconds browsers allow a click to open a tab.

The connector only does this when the relay's `host_ready` lists the
`"open_link"` capability: an older relay would drop the message, so its
windows keep opening links on the workstation. Every other call the stand-ins
see — other arguments, a window that has gone, a connector that does not
answer within two seconds — runs the real command from the rest of `PATH`.

### Clipboard between a window and its session

Herdr moves text in and out of the clipboard the same way, by running
`wl-copy`, `wl-paste`, `xclip`, `xsel` (Linux) or `pbcopy`, `pbpaste` (macOS)
from its `PATH`. Left alone those act on the workstation's clipboard, while a
window's user expects the clipboard of the device the window runs on. The same
stand-in mechanism carries both directions: the same `tool-shims/` directory
holds those commands too, each running `herdr-remote clipboard`, and the relay
advertises the `"clipboard_forward"` capability when it will route them.

A write hands the text to the connector, which sends it over the relay to the
window behind that stream only:

```json
{ "type": "clipboard_write", "clientId": "session-…", "text": "copied in Herdr" }
```

A read asks instead, tagged with a request id the connector invents per call:

```json
{ "type": "clipboard_read", "clientId": "session-…", "requestId": "…" }
```

The window answers the read with its own clipboard text — empty when the read
failed or held no text — and the relay returns it to the host, where the
request id resolves the stand-in still waiting on its socket:

```json
{ "type": "clipboard_read_reply", "clientId": "session-…", "requestId": "…", "text": "…" }
```

Clipboard text is capped at 1,000,000 characters end to end. Everything the
forward path does not understand — a non-text target like an image read, the
`primary` selection, a window or connector that has gone, a reply that never
comes within five seconds — runs the real command on the workstation, so a
self-hosted relay without the capability leaves every clipboard acting where
it always did. A workstation without clipboard tools at all emits OSC 52
instead, which the browser terminal also writes into the window's clipboard;
OSC 52 read queries get no answer.

### Windows administrator terminals

A window asks for one with `admin_tab_open`, which carries nothing. The relay
forwards it to that window's own host only when the host advertised
`admin_tabs`, and drops a repeat within a second; `ready.adminTerminalSupported`
tells the browser whether both sides can do it. The browser never names an
executable or credentials.

The host opens a new tab in its Herdr and focuses it. Herdr's API cannot start a
tab with a command of its caller's choosing, so the host waits for the tab's
shell and types `herdr-remote admin-shell` into it in that shell's syntax. Herdr
cannot focus a tab for one client either: `tab.focus` moves every client
attached to that Herdr. `admin-shell` runs with the pane's standard rights and
relays its console to an elevated PowerShell that the per-user broker starts.
When that PowerShell exits, `admin-shell` closes its pane, and with it the tab.

The broker is installed once from the Windows TUI's Keep-alive page under the
same Windows account that runs Herdr Remote; later requests start elevated
PowerShell without another UAC prompt. It listens on a random `127.0.0.1` port
and writes that port and a fresh token to `admin-broker.json` in the state
directory, which only this Windows account can read; every request must carry
the token. It does not use a named pipe: a pipe created by an elevated process
admits only Administrators, so the connector's standard token would be refused.
Herdr credentials and the socket path are not part of the elevated session.
`admin-broker uninstall` removes the task.

### When Herdr is not running

herdr-remote never starts Herdr on its own initiative. Before a window gets a
PTY, the host connector connects to Herdr's API socket; a socket file that
refuses the connection counts as no Herdr at all, because a `herdr` client
pointed at a dead socket would quietly start a server of its own inside the
herdr-remote service. Instead of a session, the window gets:

```json
{ "type": "error", "clientId": "session-…", "code": "herdr_not_running", "message": "…" }
```

The host keeps that window's `session_start` (and follows its `resize`s), and
the browser asks the user whether to start Herdr on the workstation it names.
A yes is one message, with no fields:

```json
{ "type": "herdr_start" }
```

The relay forwards it as `{ "type": "herdr_start", "clientId", "streamId" }`
to the **window's own host** — the one its device token was bound to at
handshake — and ignores anything the message says about hosts or streams. A
repeat within three seconds is dropped. The host starts Herdr as its own user,
with its configured command, arguments and socket, and never at a path owned by
another user. Under systemd it runs `herdr server` in a transient scope of its
own (`systemd-run --user --scope`), so restarting herdr-remote does not kill
it. Once the socket answers, every window of that host that was waiting gets
its session and `session_ready`; a failure comes back as `herdr_start_failed`
to the window that asked.

A socket that is there but turns the connector away is not a stopped Herdr,
and nothing is started beside it. On Windows, from Herdr 0.9.4, that is what a
server started as administrator does to a connector that is not: the window
gets `herdr_elevated`, whose message says to start Herdr from an ordinary
terminal or to set `allow_unelevated_clients = true` under `[server]` in
Herdr's config. Anything else of the kind is `herdr_socket_unavailable`.

The opposite case is herdr-remote's to fix: running as administrator — the
keep-alive Windows service does — it would start an elevated Herdr that turns
the user's own terminal away. So when its token is elevated (High or System
integrity) and Herdr is 0.9.4 or later, it starts
`herdr server --allow-unelevated-clients`, which admits ordinary clients the
way every earlier Herdr did.

`herdr.autoStart: true` in the workstation's config does the same start when
herdr-remote itself starts, at boot included. It is off by default.

## HTTP endpoints

- `GET /healthz` — unauthenticated tenant-blind liveness (no host/client counts).
- `GET /api/info` — unauthenticated UI capabilities and deployment mode; it
  does not include host, client, or PTY data.
- `GET /api/status` — workstation-scoped dashboard metrics; authenticated with
  a device token (`Authorization: Bearer …`) or host headers. It never returns
  another host's clients, PTYs, devices, or traffic.
- `GET /api/admin/status` — the standalone relay operator dashboard endpoint;
  authenticated with `X-Relay-Admin-Token` when `RELAY_ADMIN_TOKEN` is set.
- `POST /api/pair/start` — creates a pairing code for one workstation.
- `/` and `/admin` — the built frontend.

The relay operator token is intentionally separate from `RELAY_PASSWORD`: the
password is shared with workstations to let them join, while the admin token is
used only to inspect relay-wide clients, hosts, PTYs, and metrics. If no admin
token is configured, an enrolled device or host token may still use
`/api/status`, but `/api/admin/status` remains unavailable.

Pairing is authenticated with the workstation's own identity:

```
X-Herdr-Host-Id:    host-example
X-Herdr-Host-Token: ...
```

The code is minted for that `hostId` and no other, so on a shared relay nobody
can create a pairing code for a workstation they do not own. Attempts are rate
limited per client address (the right-most `X-Forwarded-For` entry when
`RELAY_TRUST_PROXY` is set, since only that one was written by the proxy), and
wrong pairing codes are also capped relay-wide per minute, however many
addresses they come from.

Pairing and device records are stored as hashes; terminal content is never
persisted by the relay.

## Pasted image files

Browsers can transfer clipboard images, and files of any type picked from the key bar, to the
workstation. Because PTY streams only consume text, the payload is saved to host state storage
and the resulting local file path is pasted into the active terminal.

Two transports exist. A host advertising the `paste_stream` capability pulls chunked uploads
(`paste_file_begin` + `paste_file_chunk`), which carry files of any size a slice at a time.
Older hosts get the one-shot `paste_file`, which carries the whole payload in one message and
is capped at 3 MB.

### Chunked upload (`paste_file_begin` → `paste_file_chunk_request` → `paste_file_chunk`)

The window announces the upload over `/ws/client`; no bytes cross yet:

```json
{
  "type": "paste_file_begin",
  "requestId": "a1B2c3D4e5F6g7H8",
  "mime": "application/octet-stream",
  "name": "video.mp4",
  "size": 7340032
}
```

- `requestId` matches `[A-Za-z0-9_-]{1,32}` and is generated by the window.
- `mime` and `name` follow the same rules as `paste_file` below. `size` is the decoded byte
  count; there is no upper bound. The number of slices is `ceil(size / 262144)` — each
  `paste_file_chunk` carries at most 256 KB before base64.
- The relay checks the MIME whitelist, requires the host's `paste_stream` capability (else
  `paste_file_host_outdated`), registers the upload, and forwards the begin to the host with
  the sanitized `name`.

The host then pulls slices it is ready to write, a few at a time:

```json
{"type": "paste_file_chunk_request", "clientId": "stream-id-1", "requestId": "a1B2c3D4e5F6g7H8", "index": 0}
```

The relay remembers which indices were requested and forwards the pull to the window, which
answers over `/ws/client`:

```json
{"type": "paste_file_chunk", "requestId": "a1B2c3D4e5F6g7H8", "index": 0, "dataBase64": "..."}
```

Only slices the host asked for are forwarded; anything else — stale, duplicated, pushed
uninvited — is dropped. For an image, the first slice must also carry the declared format's
magic bytes. The host writes each slice at `index * 256 KB`, so answers may arrive in any
order. When every slice has landed the host answers `paste_file_ready` (below), carrying the
same `requestId` so the window can tell which upload finished; errors likewise carry it.
A window that goes away mid-upload loses its registration, and the host drops the partial
file when the stream ends or after ten minutes without a slice.

### Client to relay (`paste_file`)

Sent as a JSON message over `/ws/client`:

```json
{
  "type": "paste_file",
  "mime": "image/png",
  "dataBase64": "..."
}
```

- Allowed MIME types: `image/png`, `image/jpeg`, `image/webp`, `image/gif`, and
  `application/octet-stream` for a file of any type. Only a file carries `name`, its own file
  name, which is never used as a path (see below).
- Size limit: 3 MB decoded raw binary (base64 payload must not exceed ~4 MB). The browser
  compresses an image to fit; on a host without `paste_stream` it refuses a file over the
  limit without sending it.
- Error codes returned on client error:
  - `paste_file_unsupported`: MIME type is not in the whitelist or payload is malformed.
  - `paste_file_too_large`: Decoded payload exceeds 3 MB. The connection remains open.
  - `paste_file_host_outdated`: A file was sent to a host that does not advertise the
    `paste_any_file` capability, i.e. one from before file uploads.
  - `paste_file_busy`: The window already has too many chunked uploads open.

### Relay to host

For the one-shot message, the relay validates the MIME whitelist, the 3 MB payload cap and an
image's magic bytes, replaces a file's `name` with its sanitized form
(`sanitizePasteFileName`), stamps the message with the originating client's `streamId`, and
forwards it over `/ws/host`:

```json
{
  "type": "paste_file",
  "clientId": "stream-id-1",
  "streamId": "stream-id-1",
  "mime": "image/png",
  "dataBase64": "..."
}
```

`paste_file_begin` and `paste_file_chunk` are forwarded the same way, stamped with the
originating `streamId`.

### Host processing & security

The host connector performs strict independent security checks before writing:
1. **Pinned directory**: Files are written strictly to `<stateDir>/pasted` (directory mode `0o700`).
2. **Unpredictable filename**: Generated via `crypto.randomUUID()`. An image ignores any client-supplied
   name; a file is saved as `<uuid>-<name>`, its name sanitized again on the host: no directories, no
   leading dots, only letters, digits, `.`, `_` and `-`, at most 120 characters — so the pasted path
   needs no shell quoting.
3. **Whitelisted extension**: An image's is derived directly from the validated MIME (`.png`, `.jpg`,
   `.webp`, `.gif`); a file keeps the extension of its sanitized name.
4. **Host size re-validation**: The host independently enforces the 3 MB ceiling on the one-shot
   message. Chunked uploads are instead checked per slice: each must carry exactly the bytes its
   index implies, and they are written to disk as they arrive rather than gathered in memory.
5. **Magic bytes sniffing**: Raw binary headers are validated against declared MIME — for a
   chunked upload, on the first slice:
   - PNG: `89 50 4E 47`
   - JPEG: `FF D8 FF`
   - GIF: `47 49 46 38`
   - WebP: `RIFF` (bytes 0..3) and `WEBP` (bytes 8..11)
   Mismatches are rejected to prevent file-type spoofing. Files of any type are not sniffed:
   they claim no type to spoof.
6. **File mode**: Created with mode `0o600`.
7. **Retention and pruning**: Caps at 20 files and 50 MB (oldest deleted first). Residual files older than 24 hours are deleted upon startup.

If writing or validation fails, the host returns an error over the existing channel:
```json
{
  "type": "error",
  "clientId": "stream-id-1",
  "code": "paste_file_write_failed",
  "message": "..."
}
```

### Host to relay and client (`paste_file_ready`)

Upon successfully saving the file, the host returns:
```json
{
  "type": "paste_file_ready",
  "clientId": "stream-id-1",
  "path": "/home/user/.local/state/herdr-remote/pasted/uuid.png",
  "requestId": "a1B2c3D4e5F6g7H8"
}
```

`requestId` is present only for a chunked upload. The relay routes `paste_file_ready`
exclusively to the initiating client window.

## Directory listing and downloads

A window can list the working directory of the terminal it is attached to and download
files from it. This is pull-based over the same two sockets: the file bytes only exist
on the workstation, so the host streams them a slice at a time the way terminal fonts
travel. A host advertises the feature with the `fs_browse` capability; the relay passes
it to windows as `fileListSupported` in `ready` and `session_restarted`, and answers
`fs_unsupported` when they ask anyway.

### Listing (`fs_list_request` / `fs_list_response`)

```json
{"type": "fs_list_request", "requestId": "abc123", "dir": ".."}
```

`requestId` matches `^[A-Za-z0-9_-]{1,32}$` and correlates the response and any error.
The relay stamps the client's `streamId` on the forwarded message and rate-limits
listings (repeats inside a short window are dropped).

`dir` moves the listing relative to the last one this stream was given: `'.'`
re-reads the same directory, `'..'` steps to its parent, and any other value must
name a directory that listing contained — the client can only reach directories it
was shown, and their parents. Omitted, the host resolves the terminal's own
directory again.

The host resolves the directory itself — the client never sends a path. It asks Herdr
`pane.current` for the focused pane's `foreground_cwd`, then its `cwd`, then the
session's spawn directory, and answers:

```json
{
  "type": "fs_list_response",
  "clientId": "stream-id-1",
  "requestId": "abc123",
  "cwd": "/home/user/project",
  "entries": [{"name": "src", "kind": "dir", "size": 0, "mtimeMs": 1720000000000}]
}
```

Entries carry a sanitized `name` (a basename: no separators, no dot names, no control
characters), `kind` (`file` or `dir`), `size` in bytes (always 0 for directories) and
`mtimeMs`. A listing is capped at 4096 entries, pinned to the asking stream, and the
host remembers it as that stream's download whitelist — and its navigation anchor,
since `dir` above is resolved against it.

### Download (`fs_download_request` → `fs_download_ready` → `fs_download_chunk`)

```json
{"type": "fs_download_request", "requestId": "def456", "names": ["a.txt", "src"]}
```

Every `names` entry must have appeared in that stream's last listing (unknown names get
`fs_not_found`), so a client can only ever reach basenames of the directory it was shown.
A single picked file streams as-is; several names, or any directory, are first zipped on
the host (directories recursively, symlinks skipped) into a temporary archive under
`<stateDir>/downloads` (mode `0o600`, deleted when the transfer ends). The staged
transfer is announced:

```json
{
  "type": "fs_download_ready",
  "clientId": "stream-id-1",
  "requestId": "def456",
  "name": "a.txt",
  "size": 12,
  "totalChunks": 1
}
```

`name` is the download's suggested file name — the picked name, or
`<directory basename>.zip` for an archive. The window then pulls slices strictly in
order, at most a few in flight:

```json
{"type": "fs_download_chunk_request", "requestId": "def456", "index": 0}
{"type": "fs_download_chunk", "clientId": "stream-id-1", "requestId": "def456", "index": 0, "dataBase64": "..."}
```

Slices are up to 256 KiB of raw bytes each. The relay tracks each staged transfer per
window (cap 8, oldest evicted) and at most 4 outstanding chunk pulls, so a chunk request
for an unknown or finished transfer gets `fs_download_unavailable`. A zero-byte file is
announced with `size: 0` and still delivers one empty chunk. Transfers are bounded by
128 MiB delivered (`fs_too_large` beyond it, for both the file and the zip input) and
abandoned host-side transfers are swept after ten minutes.

### Preview, rename, delete

The window may also read a listed file and mutate the listing it was shown. Names
are validated against the stream's last listing the same way download picks are —
nothing outside it can be read, renamed or removed.

```json
{"type": "fs_preview_request", "requestId": "ghi789", "name": "main.ts"}
{"type": "fs_preview_response", "clientId": "stream-id-1", "requestId": "ghi789", "name": "main.ts", "text": "...", "truncated": false}
```

The host reads at most the first 256 KiB and requires valid UTF-8; a binary answers
`fs_not_text`. `truncated` marks the file continuing past the cap.

```json
{"type": "fs_rename_request", "requestId": "jkl012", "name": "a.txt", "newName": "b.txt"}
{"type": "fs_delete_request", "requestId": "mno345", "name": "old-dir"}
{"type": "fs_mutation_done", "clientId": "stream-id-1", "requestId": "jkl012"}
```

`newName` must be a valid basename that does not yet exist (`fs_exists` otherwise);
renaming to the same name is a no-op success. Delete removes a file, or a directory
with everything inside it — the window already could type `rm -rf` into the terminal,
so this grants it nothing new. A confirmed mutation updates the listing's whitelist:
new names become downloadable, removed ones stop being reachable; the window re-reads
the directory with `fs_list_request` `dir: '.'` for fresh entries.

### Errors

Every `fs_*` failure echoes the triggering `requestId` so the window can reject exactly
the pending request:

- `fs_unsupported`: the host does not advertise `fs_browse`.
- `fs_list_failed` / `fs_download_failed`: the host could not read the directory or
  stage the transfer.
- `fs_not_found`: a requested name was not in the stream's last listing.
- `fs_not_text`: a preview asked for a file that is not valid UTF-8 text.
- `fs_exists`: a rename's `newName` is already taken.
- `fs_preview_failed` / `fs_rename_failed` / `fs_delete_failed`: the host could not
  read, rename or remove the entry.
- `fs_too_large`: the file or archive exceeds the 128 MiB cap.
- `fs_download_unavailable`: a chunk pull for a transfer the relay does not have staged.

## Agent status (`agent_status`)

The one message that is not about a terminal. Everything else here carries bytes
to and from a PTY; this carries what Herdr knows *about* the workstation, so a
phone can answer "does anything need me?" without driving a TUI through a
40-column viewport.

The host connector reads it from Herdr's own socket API: `session.snapshot`
every five seconds while at least one window is attached, on a fresh connection
each time. Nothing about it can affect a PTY — Herdr's server can be restarted
underneath a running herdr-remote and the terminals keep streaming while this
quietly fails and is asked again five seconds later.

Two things about that socket are worth writing down, because both were found
the hard way:

- **One request per connection.** Herdr answers and hangs up; a second request
  written to the same socket meets `EPIPE`. A long-lived client that reconnects
  when the server closes therefore becomes a connect-answer-close loop about
  once a second, busy no matter how rarely it asks anything. `herdr-api.js` is a
  function rather than a client for exactly this reason, and the `herdr` CLI
  connects per command too.
- **Subscriptions cannot carry status.** `events.subscribe` is the one call
  that keeps a connection open, but `pane.agent_status_changed` — the event
  that tracks what this message reports — is still scoped to a single
  `pane_id` in Herdr 0.9.3, and a request naming a pane that has gone is
  rejected whole.

So polling carries status. A second connection subscribes to the session-wide
`pane.focused`, `tab.focused`, `workspace.focused` and `pane.agent_detected`,
which only trigger an earlier read (debounced by 150 ms): events invalidate the
last snapshot, they are never applied to it, because Herdr's snapshots and
events share no sequence. From Herdr 0.9.2 a subscriber that falls behind gets
an `events_lost` error under its own request id and a closed socket; the host
resubscribes, and every `subscription_started` — first, after `events_lost`,
after a Herdr restart — triggers a read. Reads never overlap: one asked for
while another is in flight runs once that one answers.

Host to relay, sent only when the summary actually changed:

```json
{
  "type": "agent_status",
  "counts": { "blocked": 1, "done": 0, "working": 2, "idle": 0, "unknown": 0 },
  "total": 3,
  "agents": [
    {
      "paneId": "wM:p4",
      "workspaceId": "wM",
      "agent": "claude",
      "title": "adopt-herdr-0.9.1",
      "status": "blocked",
      "focused": true
    }
  ]
}
```

Unlike every other host message, this one is **broadcast**: it describes the
workstation, not one stream, so the relay hands it to every window attached to
that host rather than routing it by `streamId`. The relay re-clamps the counts
and re-applies the 16-entry cap on the way through — the fields come from
terminal titles, and they land in a status bar on every attached window.

Browsers show it as a status-bar chip and nothing else. It is deliberately not a
notification: the LAN relay is plain HTTP, where the Notification API does not
exist, and an alert per state change is the flood a status line exists to
replace.

### Acting on a pane (`pane_action`)

The `paneId` in each `agent_status` entry also names the pane a window may act
on. A window holding the control lease can send:

```json
{ "type": "pane_action", "paneId": "wM:p4", "action": "approve" }
```

`action` is one of `focus`, `approve`, `reject`, `interrupt`. The relay forwards
it to that window's own host, addressed to the window's own stream, only when
the host advertised `pane_actions` and the window is a controller; anything
else gets an `error` (`pane_actions_unsupported`, `controller_required`) or is
dropped. `ready.paneActionsSupported` — and `session_restarted`'s copy — tells
the browser whether the buttons exist before it draws them.

The host runs the action through Herdr's socket API, always focusing the pane
first so the canned key lands in the pane the user was looking at: `pane.focus`
for every action, then `pane.send_keys` with `enter` for approve, `escape` for
reject, `ctrl+c` for interrupt. The focus is global — `pane.focus` moves every
client attached to that Herdr, not just the window that asked; a pane cannot be
focused for one browser only. Success answers nothing; failure answers
`{ "type": "error", "code": "pane_action_failed" }` to the window that asked.

## Update status (`update_status`)

Whether the workstation runs the newest herdr-remote. The host connector asks
GitHub Releases each time a window opens (at most once a minute) and sends:

```json
{
  "type": "update_status",
  "current": "0.2.16",
  "installed": "0.2.16",
  "latest": "0.2.17",
  "updateAvailable": true,
  "restartPending": false,
  "updateCommand": true
}
```

`current` is the version the connector is running; `installed` is the one on
disk, ahead of it when an update was installed but herdr-remote not restarted
(`restartPending`). `updateCommand` says the workstation has `herdr-remote
`update`, which installs and restarts in one step; the browser then offers that
rather than an `npm install -g <release tarball>` command and a restart, and
connectors older than it leave the field out. The answer comes from the
`latest.json` manifest on the newest GitHub Release; only where GitHub cannot be
reached are the npm registries the machine is configured with asked instead, all
at once, the newest answer winning so a mirror that has not synced cannot hide
a release. A failed check sends nothing. The addresses come from
`packages/relay/src/protocol/release.ts`.

The relay accepts only release-shaped version strings and the three flags,
broadcasts the result to every window of that host, and replays the last one
to windows that open later. The browser shows it as a chip on the status line
with the steps to update, and toasts each release once per page.
`HERDR_REMOTE_UPDATE_CHECK=0` on the workstation turns the check off, here and
in the TUI.

A connector too old to send `version` in its hello (`hostVersion: null`) cannot
be relied on to report updates either, so the browser treats it as outdated on
its own: the status-line chip stays up with the manual steps (on Windows,
stopping the running herdr-remote first so npm can replace its files) and it is
toasted once per page. It is not a release, so it cannot be ignored. The
status endpoints list each host's `version`, falling back to the `current` of
its last `update_status`, and `latestVersion` when that status found a newer
release; the operator board shows both.

## Direct WebRTC (`p2p_webrtc`)

When the relay runs in `remote` mode (or with `RELAY_P2P_ENABLED=1`) and both
the host connector and the browser advertise `"p2p_webrtc"`
(`CAPABILITY.p2pWebrtc`) in their `capabilities`, the relay coordinates
peer-to-peer WebRTC DataChannel upgrades while keeping the relay WebSocket as
the instant-startup and automatic fallback transport. The host runs pure-TS
`werift` (lazy-loaded, zero native P2P dependencies) and the browser uses
standard `RTCPeerConnection` (desktop + iOS/Android Safari and Chrome).

### 1. Host discovery, NAT profiling & AutoNAT v2 (`host_ready.p2p` / `host_p2p_status` / `p2p_probe_result`)

On host authentication, the relay attaches a `p2p` configuration object
(`HostReadyP2pConfig`) to `host_ready`:

```json
{
  "type": "host_ready",
  "hostId": "host-example",
  "p2p": {
    "enabled": true,
    "stunPort": 3478,
    "stunAltPort": 3479,
    "stunHost": "herdr.example.com",
    "stunAltHost": "203.0.113.11",
    "iceServers": [{ "urls": "stun:herdr.example.com:3478" }],
    "companionStunServers": [
      "stun:stun.biliapi.net:3478",
      "stun:stun.pinduoduo.com:3478",
      "stun:stun.douyucdn.cn:18002",
      "stun:stun.cloudflare.com:3478",
      "stun:stun.nextcloud.com:443",
      "stun:stun.l.google.com:19302"
    ],
    "probeNonce": "..."
  }
}
```

- **Built-in dual-port STUN & companion pool**: Setting `RELAY_STUN_PORT`
  (e.g. `3478`) starts a dual-stack IPv4/IPv6 RFC 5389/5780 UDP STUN server
  inside `herdr-remote-relay`. `RELAY_STUN_ALT_PORT` automatically defaults to
  `stunPort + 1` (`3479`, or `0` to disable) for Change-Port classification;
  configuring `RELAY_STUN_ALT_BIND` / `RELAY_STUN_ALT_HOST` adds a second IP
  for full 2-IP × 2-port RFC 5780 `OTHER-ADDRESS` and Change-IP responses.
  `companionStunServers` supplements relay STUN with a domestic + global pool
  (`DEFAULT_COMPANION_STUN_SERVERS`).
- **Host NAT profile (`host_p2p_status`)**: The host probes the fastest STUN
  servers, classifies its NAT behavior (`natType`: `open`, `full_cone`,
  `address_restricted`, `port_restricted`, `symmetric_sequential`,
  `symmetric_random`, `udp_blocked`, or `unknown`) and sequential `portStride`,
  probes global IPv6 reachability (`ipv6Status`: `open`, `firewalled`, `none`),
  attempts router port mapping (`PCP` → `NAT-PMP` → `UPnP IGD` for UDP and TCP,
  reporting `upnpMapped: { udp, tcp }`), advertises RFC 6544 passive ICE-TCP
  support (`iceTcpEnabled`), and publishes:

```json
{
  "type": "host_p2p_status",
  "ready": true,
  "natType": "port_restricted",
  "portStride": 2,
  "ipv6Status": "open",
  "upnpMapped": { "udp": true, "tcp": false },
  "iceTcpEnabled": true,
  "relayStunReachable": true,
  "probeCandidates": [
    { "ip": "203.0.113.42", "port": 51820, "proto": "udp", "scope": "upnp" }
  ]
}
```

- **AutoNAT v2 dial-back (`p2p_probe_result`)**: When `host_p2p_status` carries
  `probeCandidates` (at most `P2P_MAX_PROBE_CANDIDATES = 8`), the relay runs
  SSRF-safe UDP/TCP dial-back probes against public IPs only (strictly blocking
  loopback, RFC 1918, link-local/metadata, CGNAT, Clash Fake-IP, ULA, multicast,
  and IPv4-mapped bypasses, rate-limited with a 5 s cooldown and single
  in-flight guard). Probes carry `probeNonce` (`HERDR-PROBE1\0` /
  `HERDR-PROBE-ACK1\0`, verified in constant time) and return:

```json
{
  "type": "p2p_probe_result",
  "results": [
    { "ip": "203.0.113.42", "port": 51820, "proto": "udp", "reachable": true }
  ]
}
```

  The host uses dial-back results to verify genuine IPv6 openness and detect
  double NAT behind UPnP routers, then republishes `host_p2p_status`. Whenever
  the host newly becomes `ready` or materially changes its NAT/IPv6/UPnP/probe
  profile, the relay automatically nudges eligible non-fatal relayed browsers
  with fresh attempts (`p2p_prepare` followed by `p2p_retry_ready`). The host
  also rescans network interfaces periodically and repeats discovery on changes.

### 2. WSS-first instant startup, ordering & strategy (`session_start.p2p` / `ready.p2p`)

Terminal I/O always begins immediately over the relay WebSocket (`relayFirst:
true`) so the user never waits on ICE gathering before seeing output. WebRTC
negotiates in parallel in the background.

To prevent browser offers from racing ahead of host session registration, the
relay **always sends `session_start` to the host strictly before sending `ready`
to the browser** (and sends `p2p_prepare` to the host strictly before
`p2p_retry_ready` to the browser on retries). Initial `ready.p2p` is attached
once the host has reported `host_p2p_status` with `ready: true`:

- **Relay → Host (`session_start.p2p` / `p2p_prepare`)**:
  `{ sessionId, attemptId, token, iceServers, startDelayMs?, strategy }`.
- **Relay → Browser (`ready.p2p` / `session_restarted.p2p` / `p2p_retry_ready`)**:
  `{ enabled: true, attemptId, sessionId, token, iceServers, startDelayMs?,
  strategy, hostNatType?, relayFirst: true }`.

For each host + browser pair, the relay's strategy engine:

1. **Selects `strategy`** from `host_p2p_status`, cached/observed browser NAT
   (learned passively from trickled `srflx` candidates and prior retry reports),
   and TURN availability:
   - `standard`: normal ICE-UDP + ICE-TCP negotiation.
   - `tcp_preferred`: host UDP is blocked and `iceTcpEnabled` is true; trims
     STUN wait so ICE-TCP establishes quickly.
   - `predict_host_ports`: host is behind `symmetric_sequential` NAT.
   - `predict_browser_ports`: host is restricted cone and browser is suspected
     or observed symmetric NAT.
   - `birthday_punch`: once initial dual-stack WebRTC fails between a
     restricted-cone host (`port_restricted` / `address_restricted`) and a
     symmetric NAT4 browser, escalates to Tailscale-inspired IPv4 Birthday
     Paradox hole punching (browser opens a lightweight pool of ICE-only
     PeerConnections aimed at the host's single STUN-mapped UDP socket while
     the host sprays paced NAT3 pinholes and bridges the first colliding tuple
     to a local WebRTC endpoint).
   - `skip_hopeless`: both peers are behind `symmetric_random` NAT with no UPnP,
     open IPv6, or TURN; both sides skip WebRTC immediately and report
     `fallbackReason: "dual_random_symmetric"` (`fatal: true`).
2. **Synchronizes hole-punching (`startDelayMs`)**: DCUtR-inspired RTT/2
   compensation holds the peer with the shorter EWMA WebSocket ping/pong RTT
   back by `|browserRtt - hostRtt| / 2` (capped at `250 ms`) so both peers send
   initial ICE checks at roughly the same instant.
3. **Curates `iceServers`** (up to `P2P_MAX_ICE_SERVERS = 8`): relay primary +
   secondary STUN ports (and alt IP if configured), up to 4 balanced companion
   STUNs (up to 6 when built-in STUN is off), plus freshly minted ephemeral
   HMAC-SHA1 TURN REST credentials when `RELAY_TURN_URLS` and
   `RELAY_TURN_SECRET` are set.

### 3. Bidirectional Trickle ICE (`p2p_signal`) & host NAT traversal

The **browser is the offerer** and creates an ordered, reliable DataChannel
labeled `P2P_DC_LABEL = "herdr-p2p"` (`binaryType = "arraybuffer"`). Both sides
exchange Trickle ICE messages over the relay WebSocket:

```json
{
  "type": "p2p_signal",
  "sessionId": "p2p-…",
  "attemptId": "att-…",
  "signal": {
    "kind": "candidate",
    "candidate": "candidate:…",
    "sdpMid": "0",
    "sdpMLineIndex": 0
  }
}
```

`signal` is a discriminated payload: `{ "kind": "offer", "sdp" }`,
`{ "kind": "answer", "sdp" }`, `{ "kind": "candidate", "candidate", "sdpMid"?,
"sdpMLineIndex"? }`, `{ "kind": "end_of_candidates" }`, or (under
`birthday_punch`) `{ "kind": "birthday_host_ready", ... }`,
`{ "kind": "birthday_offers", ... }`, and `{ "kind": "birthday_winner", "ufrag" }`.
Host-originated signals also carry `clientId` / `streamId` on the host-relay hop.

- **Strict validation & Fake-IP filtering**: The relay and both peers require
  active matching `sessionId` and `attemptId`, enforce size ceilings
  (`P2P_MAX_SDP_BYTES = 65_536`, `P2P_MAX_CANDIDATE_BYTES = 1_024`,
  `P2P_MAX_MID_LENGTH = 64`), and drop candidates whose address matches
  `isBlockedCandidateIp` — including Clash/Mihomo/Sing-box Fake-IP
  (`198.18.0.0/15`, `fdfe:dcba:9876::/48`), unspecified, loopback, link-local,
  and multicast/broadcast ranges — while allowing RFC 6762 `.local` mDNS names
  emitted by browsers. The host also excludes blocked/virtual/Docker local
  interfaces via `iceFilterCandidatePair`.
- **UPnP IGD / PCP / NAT-PMP trickling**: As `werift` gathers private IPv4 host
  candidates (UDP and passive TCP), the host requests router port mappings in
  order `PCP` (RFC 6887) → `NAT-PMP` (RFC 6886) → `UPnP IGD` (v1/v2), renews
  leases at 50% lifetime, unmaps them on teardown, and trickles synthesized
  RFC 8839 `srflx` candidates (`candidate:upnpu…` / `candidate:upnpt…`) before
  sending `end_of_candidates`.
- **RFC 6544 ICE-TCP passive**: Enabled on the host by default (`iceUseTcp` +
  `iceTcpPassive`) without binding external mapped IPs on the local TCP socket
  (avoiding `EADDRNOTAVAIL`), allowing direct TCP DataChannels when UDP is
  blocked or heavily throttled. Setting `HERDR_REMOTE_DIRECT_PORT` pins host
  ICE sockets to a 64-port `icePortRange` starting at that port.
- **Symmetric NAT port-stride prediction**:
  - Under `predict_host_ports` (or `symmetric_sequential` host NAT), the host
    trickles up to 20 predicted local `srflx` candidates derived from its
    measured `portStride`.
  - When observing 2+ browser `srflx` candidates across distinct STUN servers,
    the host classifies browser NAT behavior and, for `symmetric_sequential`,
    injects up to 32 predicted remote candidates into `werift` while withholding
    the remote `end_of_candidates` (`null`) marker until predictions are added
    (RFC 8838).

### 4. DataChannel framing (`herdr-p2p`), authentication & lossless cutover

All messages on the `herdr-p2p` DataChannel use a 5-byte length-prefixed header
(`P2P_FRAME_HEADER_BYTES = 5`): 1-byte kind (`0x00` = raw binary PTY payload,
`0x01` = UTF-8 JSON control message) followed by a big-endian `uint32` payload
byte length (capped at `P2P_MAX_MESSAGE_BYTES = 8 MiB`).

- **Chunking & backpressure**: Outbound frames exceeding `P2P_DC_CHUNK_BYTES =
  16_384` (16 KiB) are sliced into ≤ 16 KiB SCTP messages (`chunkP2pFrame`) so
  large Kitty graphics frames, fonts, and uploads stay below every browser's
  SCTP `maxMessageSize`. Both peers pause sending when `bufferedAmount >=
  P2P_DC_BUFFERED_HIGH_BYTES` (`524_288`) and resume on `bufferedAmountLow`
  (`P2P_DC_BUFFERED_LOW_BYTES = 65_536`). Receivers reassemble chunks in O(N)
  via `P2pFrameDecoder`.
- **Authentication & lossless ordered cutover**:
  1. On DataChannel `open`, the browser sends `{ "type": "p2p_hello",
     "sessionId", "attemptId", "token" }` on the DataChannel.
  2. The host validates the single-use `token` in constant time (within
     `4_000 ms` of open and `30_000 ms` of issuance, consuming it immediately),
     replies `{ "type": "p2p_ready", "sessionId", "attemptId" }` on the
     DataChannel, places the stream into `cutover` (holding new PTY output up
     to 4 MiB), and sends `{ "type": "p2p_cutover", "sessionId", "attemptId" }`
     over the TCP-ordered **relay WebSocket**.
  3. Because `p2p_cutover` travels behind all previously queued relayed PTY
     frames, the browser drains every earlier relayed byte first, switches
     stream I/O to the DataChannel upon receiving `p2p_cutover`, and replies
     `{ "type": "p2p_cutover_ack", "sessionId", "attemptId" }` on the
     **DataChannel**.
  4. On `p2p_cutover_ack`, the host transitions to `direct` and flushes held
     PTY output over the DataChannel — guaranteeing zero reordered, duplicated,
     or dropped ANSI bytes. If cutover times out (`2_000 ms`) or the hold buffer
     overflows, the host flushes held output over the relay WebSocket and
     reports `cutover_failed`.
- **Direct vs. relay routing**: Once `direct`, raw binary PTY I/O and
  per-stream transfers (font chunks/subsets, directory listings/downloads,
  chunked paste, link/clipboard forwarding, stream errors) travel directly over
  DTLS-encrypted SCTP with zero data bytes crossing the relay. Signaling and
  coordination (`p2p_signal`, `p2p_report`, `p2p_retry`) and workstation-wide
  broadcasts (`agent_status`, `update_status`) remain on the relay WebSocket.

### 5. Telemetry (`p2p_report` / `p2p_state`), fatal fallbacks & retries

Both browser and host inspect `RTCPeerConnection.getStats()` on direct connect
and report state changes to the relay with `p2p_report`:

```json
{
  "type": "p2p_report",
  "sessionId": "p2p-…",
  "attemptId": "att-…",
  "mode": "direct",
  "scope": "upnp",
  "protocol": "udp",
  "ipFamily": "ipv4",
  "candidateType": "srflx",
  "hostNatType": "port_restricted",
  "browserNatType": "port_restricted",
  "strategy": "standard",
  "rttMs": 18
}
```

The relay sanitizes and merges reports (preserving authoritative host `upnp`
scope), updates `/api/status` and `/api/admin/status`
(`HostInfo.p2p*` and `ConnectedClientInfo.p2p*`), feeds its NAT observation
cache, and mirrors the reconciled state to the other peer as `p2p_state`.

- **Fallback reasons (`P2pFallbackReason`)**: `webrtc_unsupported`,
  `webrtc_blocked`, `dual_random_symmetric`, `udp_blocked`, `stun_unreachable`,
  `ice_failed`, `timeout`, `disconnected`, `p2p_disabled`, `host_unavailable`,
  `cutover_failed`. Privacy extensions that break WebRTC (constructor throws or
  zero local candidates gathered) are classified as `webrtc_blocked`.
- **Fatal failures & smart retry (`P2pFatalFallbackReasons`)**: Deterministic
  failures (`webrtc_unsupported`, `webrtc_blocked`, `dual_random_symmetric`,
  `udp_blocked`, `p2p_disabled`) carry `fatal: true`. Non-fatal fallbacks retry
  with exponential backoff (`P2P_RETRY_INITIAL_MS = 5_000` up to
  `P2P_RETRY_MAX_MS = 60_000`) via `{ "type": "p2p_retry", "browserNatType"?,
  "reason"? }` (rate-limited to 20 requests/minute per window). When
  `fatal: true`, periodic backoff stops until a network `online` event, a
  relay-initiated `p2p_retry_ready`, or an explicit user retry.

### 6. DataChannel frame compression & binary file chunks (`p2p_compress`, `p2p_binary_chunks`)

During the `p2p_hello` / `p2p_ready` handshake on the DataChannel, peers may
negotiate `p2p_compress` and `p2p_binary_chunks`:

- **`0x02` / `0x03` compressed frames**: Payloads ≥ 1,024 bytes may be sent as
  `deflate-raw` compressed binary (`0x02`) or JSON (`0x03`) frames whenever
  compression shrinks the payload. Both compressed wire length and decompressed
  output are strictly capped at `P2P_MAX_MESSAGE_BYTES` (8 MiB).
- **`0x04` binary chunk frames**: Direct `fs_download_chunk` and
  `paste_file_chunk` slices may travel as `2-byte uint16BE metaLen` + UTF-8 JSON
  metadata + raw binary slice bytes, eliminating Base64 overhead on P2P links.

## Optional Relay End-to-End Encryption (`relay_e2ee`)

When both host and browser advertise `"relay_e2ee"` (`CAPABILITY.relayE2ee`),
the relay blindly forwards handshake and encrypted envelopes without ever
holding session keys:

1. On `session_start`, the host sends `{ "type": "e2ee_init", "clientId",
   "publicKey", "salt" }` (uncompressed SEC1 P-256 public key + 32-byte salt)
   and the browser replies `{ "type": "e2ee_ack", "publicKey", "pskId"? }`.
2. Both sides derive directional AES-256-GCM keys (`host → client` and
   `client → host`) via ECDH P-256 + HKDF-SHA256 (mixing an optional 256-bit
   pairing pre-shared key carried in the pairing URL `#e2ee=` fragment, which is
   never sent to the relay) and compute a deterministic 6-character Safety
   Fingerprint.
3. Relayed binary PTY frames carry a `0xEE` magic byte + 12-byte monotonic
   direction/counter IV + AES-256-GCM ciphertext and tag. Sensitive per-stream
   JSON messages (`clipboard_*`, `open_link`, `paste_file*`, `fs_*`) travel
   inside `{ "type": "e2ee_msg", "iv", "ciphertext" }` envelopes. When a stream
   switches to direct DTLS WebRTC, double-encryption is skipped and resumes
   automatically on relay fallback.

## Additional Capabilities & HTTP Endpoints

- **Direct directory writes (`fs_write`)**: Hosts advertising `fs_write`
  (reported as `fileWriteSupported` on `ready` / `session_restarted`) support
  `fs_mkdir_request`, multi-parent `dir` chains (`../..`), and pull-based atomic
  directory uploads (`fs_upload_begin` → `fs_upload_chunk_request` →
  `fs_upload_chunk` → `fs_mutation_done`, capped at 128 MiB) strictly within the
  stream's last listed directory.
- **Pane text replies (`pane_reply`)**: Hosts advertising `pane_reply` (reported
  as `paneReplySupported`) extend `pane_action` with `action: "reply"`,
  sanitized `text` (≤ 500 chars), and `submit` (default `true`).
- **Host-scoped device management**: Authenticated with `X-Herdr-Host-Id` +
  `X-Herdr-Host-Token`, `GET /api/host/devices`,
  `DELETE /api/host/devices/:deviceId`, and `DELETE /api/host/devices` list and
  immediately revoke paired devices belonging exclusively to that host.
- **VAPID Web Push**: Authenticated with a paired device token,
  `GET /api/push/vapid-key`, `POST /api/push/subscribe` (SSRF-guarded HTTPS
  endpoints), and `DELETE /api/push/subscribe` manage RFC 8291/8292 push
  subscriptions triggered on `agent_status` transitions to `blocked` or `done`.
- **Prometheus metrics (`GET /metrics`)**: Opt-in via `RELAY_METRICS_ENABLED=1`
  (returns 404 when disabled; enforces `X-Relay-Admin-Token` or
  `Authorization: Bearer <adminToken>` when `RELAY_ADMIN_TOKEN` is set).
- **Host agent summary on `/api/status`**: Each host row in `/api/status`
  carries its latest sanitized `agentStatus` counts so multi-host browsers can
  poll background workstations without opening extra PTYs.

