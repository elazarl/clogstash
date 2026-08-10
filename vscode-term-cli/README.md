# vscode-term-cli

Drive VS Code's integrated terminals from outside the editor, over a Unix socket
that speaks [cmux](https://github.com/manaflow-ai/cmux)'s control protocol — so
the stock `cmux` CLI works against a VS Code window unmodified.

```console
$ export CMUX_SOCKET_PATH=~/.local/state/vscode-term-cli/vscode-term.sock

$ cmux ping
PONG

$ cmux workspace list
* workspace:1  zsh  [selected]
  workspace:2  build

$ cmux workspace create --cwd ~/src/api --command 'npm run dev'
OK workspace:3

$ cmux send --workspace workspace:3 'curl localhost:3000/health\n'
OK surface:3

$ cmux read-screen --workspace workspace:3 --lines 20
```

## Why this exists

VS Code has no supported way to enumerate or drive its integrated terminals from
another process. The extension API does (`vscode.window.terminals`,
`Terminal.sendText`, shell integration), so this extension puts that API behind
a socket and reuses a protocol that already has a CLI, a documented contract and
several client bindings, rather than inventing another one.

## Install

No marketplace release yet. Build and install the VSIX:

```console
git clone https://github.com/aiherd-dev/vscode-term-cli
cd vscode-term-cli
npm install
npm run compile
npx @vscode/vsce package
code --install-extension vscode-term-cli-*.vsix
```

The extension activates on startup and prints its socket path in the status bar
(`$(terminal) term-cli`); click it to copy the `CMUX_SOCKET_PATH` export line.

## Socket path

Default: `~/.local/state/vscode-term-cli/vscode-term.sock`
(`$XDG_STATE_HOME` is honored).

This deliberately is **not** cmux's own `~/.local/state/cmux/cmux.sock`. If cmux
is installed, sharing that path would mean two servers racing for it and the CLI
reaching whichever bound last. Point the CLI here explicitly instead:

```console
export CMUX_SOCKET_PATH=~/.local/state/vscode-term-cli/vscode-term.sock   # or
cmux --socket ~/.local/state/vscode-term-cli/vscode-term.sock workspace list
```

Override with the `termCli.socketPath` setting. When several VS Code windows are
open, the first one binds the configured path and the rest bind
`vscode-term-<pid>.sock` beside it — check each window's status bar for the path
it actually got.

## Model mapping

cmux addresses a window → workspace → pane → surface tree. VS Code terminals are
a flat list, so each terminal is reported as one workspace holding one pane
holding one surface:

| cmux handle    | vscode-term-cli                          |
| -------------- | ---------------------------------------- |
| `window:1`     | the VS Code window                       |
| `workspace:N`  | terminal N                               |
| `pane:N`       | terminal N (always one pane)             |
| `surface:N`    | terminal N (always one surface)          |
| `tab:N`        | alias for `surface:N`                    |

Every handle kind therefore resolves to the same terminal, which is what makes
`cmux send`, `cmux send --workspace workspace:2` and
`cmux send --surface surface:2` all address the terminal you expect. Handles
accept a UUID, a `kind:N` ref, or the list index the CLI resolves for you.

Ordinals are minted per terminal across all three kinds at once, so
`workspace:2`, `pane:2` and `surface:2` are always the same terminal — unlike
cmux, which mints lazily per payload and can leave one object as `workspace:2`
but `surface:5`. Ordinals are never reused: when a terminal closes, its whole
row of ordinals retires and later terminals keep counting up.

## Supported methods

Protocol v2 (newline-delimited JSON) plus the v1 `ping` probe.

| Method | Notes |
| --- | --- |
| `system.ping` / `system.capabilities` / `system.identify` / `system.tree` | `cmux ping`, `capabilities`, `identify`, `tree` |
| `window.list` / `window.current` | always exactly one window |
| `workspace.list` / `workspace.current` | `cmux workspace list` |
| `workspace.create` | `cmux workspace create --cwd --name --command --env` |
| `workspace.close` / `workspace.select` / `workspace.rename` | rename focuses the terminal first (see limitations) |
| `pane.list` / `pane.surfaces` / `pane.create` / `pane.focus` | `cmux list-panes`, `new-pane` |
| `surface.list` / `surface.current` / `surface.create` / `surface.split` / `surface.close` / `surface.focus` | `cmux new-split`, `close-surface` |
| `surface.send_text` / `surface.send_key` | `cmux send`, `cmux send-key` |
| `surface.read_text` | `cmux read-screen` — shell-integration only, see below |

`surface.send_key` accepts cmux's key names: `enter`, `escape`, `tab`,
`backspace`, `delete`, `up`/`down`/`left`/`right`, `home`, `end`,
`pageup`/`pagedown`, `shift+tab`, `ctrl+<letter>`, `alt+<key>`, and the aliases
`sigint`, `eof`, `sigtstp`, `sigquit`.

Anything else answers `method_not_found`, so `cmux browser …`, `cmux vm …`,
`cmux feed`, notifications and the tmux-compat verbs are not available — this
server is terminals only.

## Reading terminal output

This is the one place where the extension cannot be faithful, and it is worth
being blunt about why: **VS Code exposes no API for reading a terminal's
buffer.** Not the visible screen, not the scrollback.

What `surface.read_text` returns instead is a capture buffer fed by shell
integration — `window.onDidStartTerminalShellExecution` plus
`execution.read()` — which means:

- only output from commands **shell integration reports** is captured, and only
  from the moment this extension started watching the terminal;
- a terminal without active shell integration returns
  `{"ok":false,"error":{"code":"unavailable",…}}` rather than a misleading empty
  string;
- full-screen TUIs (vim, htop, a curses installer) produce escape-sequence soup,
  not a rendered screen. `--lines N` tails the capture; `raw: true` keeps escape
  sequences instead of stripping them.

Cap the buffer with `termCli.captureLimit` (default 200k characters), or turn
capture off entirely with `termCli.captureOutput: false`.

If you need exact terminal contents, wrap the process instead of scraping the
UI: `script -q out.log <cmd>`, or run inside tmux and `tmux capture-pane -pS -`.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `termCli.enabled` | `true` | Listen on startup |
| `termCli.socketPath` | `""` | Socket path; empty means the default above |
| `termCli.captureOutput` | `true` | Record shell-integration output for `read_text` |
| `termCli.captureLimit` | `200000` | Max captured characters per terminal |
| `termCli.allowCreate` | `true` | Allow clients to create terminals |
| `termCli.allowSend` | `true` | Allow clients to send text and keys |

## Security

The socket is the trust boundary, and it is a low one on purpose: **any process
running as you can connect and run commands in your terminals.** The socket file
lives under your own state directory with a 0700 parent, and the cmux CLI
refuses to connect to a socket not owned by the current uid — but there is no
token, and unlike cmux this server does not verify the peer's process ancestry
(a VS Code window has no cmux process tree to descend from).

Treat it as equivalent to leaving a shell open. If that is not acceptable in
your environment, set `termCli.enabled: false`, or keep `allowSend`/`allowCreate`
off and use it read-only.

`CMUX_SOCKET_CAPABILITY` envelopes (`_cmux_capability_v1 <token> <command>`) are
accepted and the token is discarded, so commands issued from inside a cmux
terminal work without special handling.

## Without cmux installed

`scripts/term-cli.mjs` is a dependency-free client for the same socket:

```console
node scripts/term-cli.mjs list
node scripts/term-cli.mjs new --cwd ~/src --command 'npm test'
node scripts/term-cli.mjs send workspace:2 'echo hi\n'
node scripts/term-cli.mjs key workspace:2 ctrl+c
node scripts/term-cli.mjs read workspace:2 --lines 40
node scripts/term-cli.mjs rpc surface.list '{}'
```

Or speak it by hand — one JSON object per line, one reply line per request:

```console
$ printf '{"id":1,"method":"workspace.list","params":{}}\n' \
    | nc -U ~/.local/state/vscode-term-cli/vscode-term.sock
```

## Limitations

- **One window per socket.** Each VS Code window is its own extension host and
  its own server, so `window.list` always reports exactly one window.
- **No renaming without focus.** VS Code has no rename API, only the
  `workbench.action.terminal.renameWithArg` command acting on the active
  terminal, so `workspace.rename` focuses the target first.
- **Splits are not introspectable.** `surface.split` / `pane.create` split from
  the target terminal, but the API cannot report grouping afterwards, so the
  result is still listed as its own workspace/pane/surface.
- **No `process_id`.** `Terminal.processId` is a promise; reporting it would
  make every listing async, so it is always `null` on the wire.
- **`focus` defaults to false** on create, following cmux's socket policy that
  automation must not steal focus.

## Development

```console
npm install
npm run compile      # build to out/
npm test             # protocol tests over a real Unix socket, no VS Code needed
```

The protocol layer is decoupled from VS Code behind the `TerminalHost` interface
(`src/host.ts`), so `test/protocol.test.ts` drives the real server and dispatcher
against a fake host, with a client that frames requests exactly like
`cmux`'s `SocketClient.send` does.

## License

MIT
