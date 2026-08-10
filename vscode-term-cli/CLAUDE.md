# vscode-term-cli — agent orientation

A VS Code extension that exposes the window's integrated terminals over a Unix
socket speaking [cmux](https://github.com/manaflow-ai/cmux)'s v2 control
protocol, so the stock `cmux` CLI drives them unmodified.

**Read `docs/RESEARCH.md` before changing anything protocol-facing.** It is a
source-cited brief on VS Code's terminal architecture, exactly what the extension
API does and does not expose, the cmux wire contract, and the reasoning behind
each design decision here. It exists so you do not have to re-derive any of it.

## Build and test

```bash
npm install
npm run compile   # tsc → out/
npm test          # tsc → out-test/ then node --test; no VS Code instance needed
```

Tests drive the real server and dispatcher over a real Unix socket against a fake
`TerminalHost`, with a client that frames requests exactly like cmux's
`SocketClient.send`. If you add a method, add a test at that level — do not mock
the socket.

## Layout

`src/protocol.ts` wire format · `src/handles.ts` `kind:N` refs ·
`src/host.ts` the VS Code seam · `src/dispatch.ts` method table ·
`src/server.ts` listener · `src/vscodeHost.ts` the only file importing `vscode` ·
`src/extension.ts` activation · `scripts/term-cli.mjs` dependency-free client.

## Invariants

1. Exactly one line plus `\n` per request; nothing unsolicited on the socket.
2. Every object reports both a UUID-shaped `id` and a `kind:N` `ref`.
3. Replies must satisfy `isCompleteSingleLineResponse` (ported in `test/client.ts`).
4. Non-focus verbs must not move focus (cmux socket policy).
5. `dispatch.ts` must never import `vscode`.
6. Unsupported requests fail with a cmux error code, never a silent success.

## Two things that will surprise you

- **VS Code has no API for reading a terminal's buffer.** `surface.read_text` is
  served from shell-integration capture and reports `unavailable` when it has
  nothing, rather than returning `""`. `docs/RESEARCH.md` §3 lists every
  alternative found, with costs.
- **cmux has no terminal-output event either**, so that limitation costs no
  protocol compatibility. `docs/RESEARCH.md` §4.
