# Research brief: VS Code terminals, the cmux control protocol, and this extension

Audience: an AI agent picking up `vscode-term-cli` with no prior context. Everything
here was read out of source, not recalled. Citations are `path:line` into the
repos named under [Provenance](#provenance) — re-verify rather than trust if a
claim is load-bearing for a change you are about to make.

Read [Section 8](#8-project-state) first if you just need to change code.

---

## Provenance

| Repo | Commit | Date | Version |
| --- | --- | --- | --- |
| `microsoft/vscode` | `5a36a9c68ce6300f94225aff5f8db533671af98b` | 2026-08-10 | 1.133.0 |
| `manaflow-ai/cmux` | `be29dfa7c5863fa97c43d7b2263bf43c70d07aa8` | 2026-08-09 | — |
| `@anthropic-ai/claude-code` (CLI binary) | — | — | 2.1.226 |

Neither source repo is vendored here. To re-check a citation:

```bash
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/microsoft/vscode
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/manaflow-ai/cmux
```

Paths below are repo-relative. `src/...` paths are VS Code; `CLI/`, `Sources/`,
`Packages/`, `docs/` paths are cmux. Line numbers are from the commits above and
will drift; grep the quoted identifier instead.

Claude Code facts were read from the shipped single-file build
(`/opt/claude-code/bin/claude`, a ~283 MB bun bundle with the JS inlined). It
ships no VSIX, so only the **client** half of the IDE protocol was observable —
which is the half that defines the contract.

---

## 1. VS Code terminal architecture

Four processes. The pty host is the important one: it is not in the renderer, and
it outlives windows.

```
┌─ pty host ── Electron UtilityProcess, one per application ────────────────┐
│ ptyHostMain.ts → PtyService → PersistentTerminalProcess → TerminalProcess │
│ node-pty spawns the shell. A headless xterm.js per terminal exists here   │
│ only to serialize state. Survives window reload; replays on reattach.     │
└───────────────▲──────────────────────────────▲───────────────────────────┘
                │ MessagePort (data hot path)  │ IPC
┌─ renderer ────┴─────────────────┐  ┌─────────┴─ main ─────────────────────┐
│ TerminalService                 │  │ PtyHostService: spawns/restarts the  │
│  → TerminalGroupService         │  │ pty host, forwards log level down    │
│    / TerminalEditorService      │  │ electronPtyHostStarter.ts            │
│  → TerminalInstance             │  └──────────────────────────────────────┘
│  → TerminalProcessManager       │
│  → XtermTerminal (xterm.js)     │
└───────────────▲─────────────────┘
                │ extHost RPC: MainThreadTerminalService ⇄ ExtHostTerminalService
┌─ extension host ─────────────────────────────────────────────────────────┐
│ vscode.window.terminals / sendText / shellIntegration / Pseudoterminal   │
└──────────────────────────────────────────────────────────────────────────┘
```

- Pty host launch: `src/vs/platform/terminal/electron-main/electronPtyHostStarter.ts:59-66`
  — `UtilityProcess.start({ type: 'ptyHost', name: 'pty-host', entryPoint: 'vs/platform/terminal/node/ptyHostMain' })`.
  The `name` is what `code --status` prints, via the pid→name map at
  `src/vs/platform/utilityProcess/electron-main/utilityProcess.ts:326`.
- Renderer↔pty-host direct channel: `acquirePort('vscode:createPtyHostMessageChannel', …)`
  at `src/vs/workbench/contrib/terminal/electron-browser/localTerminalBackend.ts:123-135`,
  served by the `ptyHostWindow` channel (`src/vs/platform/terminal/node/ptyHostMain.ts:92`).
- Log level propagates into the pty host live via `RemoteLoggerChannelClient`
  (`ptyHostService.ts:184`, `src/vs/platform/log/common/logIpc.ts:150-156`) — it
  re-sends on every change, so "Developer: Set Log Level → Trace" takes effect
  without a restart. Consequence: `terminalProcess.ts:333` logs
  `node-pty.IPty#onData <data>` at trace, i.e. **every byte of every terminal**
  lands in `~/Library/Application Support/Code/logs/<ts>/ptyhost.log`. No terminal
  id on those lines, so multiple terminals interleave.
- Remote (SSH/WSL/Codespaces/web): the same `IPtyService` runs on the server
  behind `src/vs/server/node/remoteTerminalChannel.ts`; the renderer swaps
  `localTerminalBackend` for `remoteTerminalBackend`. The extension API is
  identical either way — do not special-case remote.

### Renderer object model

| Layer | File | Role |
| --- | --- | --- |
| `TerminalService` | `terminal/browser/terminalService.ts` | all instances, active instance, shutdown/persist |
| `TerminalGroupService` / `TerminalEditorService` | `terminalGroupService.ts` / `terminalEditorService.ts` | panel groups+splits vs terminal-as-editor |
| `TerminalInstance` | `terminalInstance.ts` | one terminal: title, icon, capabilities, xterm |
| `TerminalProcessManager` | `terminalProcessManager.ts` | picks a backend, owns process lifecycle |
| `XtermTerminal` | `xterm/xtermTerminal.ts` | xterm.js + addons; `getContentsAsText()` at `:384` |
| `DetachedTerminal` | `detachedTerminal.ts` | headless xterm, no process (test output, chat) |

Feature work lives in ~25 contributions under `src/vs/workbench/contrib/terminalContrib/`:
`accessibility autoReplies chat chatAgentTools clipboard commandGuide developer
environmentChanges find history inlineHint links notification quickAccess quickFix
resizeDimensionsOverlay sendSequence sendSignal stickyScroll suggest telemetry
typeAhead voice wslRecommendation zoom`.

### Shell integration

A shell rc script emits `OSC 633 ; … ST`
(`src/vs/platform/terminal/common/xterm/shellIntegrationAddon.ts:48`, `VSCode = 633`):
`A` prompt start, `B` prompt end, `C` pre-exec, `D [;exit]` post-exec,
`E [;cmdline[;nonce]]` command line. The addon turns these into a per-instance
**capability store** (`src/vs/platform/terminal/common/capabilities/capabilities.ts:17-47`):
`CwdDetection`, `NaiveCwdDetection`, `CommandDetection`, `PartialCommandDetection`,
`BufferMarkDetection`, shell-env detection.

`CommandDetection` is the keystone: it provides `ITerminalCommand.getOutput()`,
`getOutputMatch()`, `hasOutput()` (`capabilities.ts:327-329`). Decorations,
rerun-command, quick fixes, copy-last-output and core's own chat terminal tool all
depend on it. Without shell integration, most of that degrades to nothing.

Env injected into every integrated terminal — useful as an identity signal from
inside a shell:

- `TERM_PROGRAM=vscode` (`terminal/common/terminalEnvironment.ts:63`)
- `VSCODE_INJECTION=1`, `VSCODE_NONCE` when shell integration is active
  (`platform/terminal/node/terminalEnvironment.ts:89-93`)
- `VSCODE_IPC_HOOK_CLI` is deliberately preserved through env sanitization
  (`terminal/common/terminalEnvironment.ts:295`) and is unique per window.

### Persistence

The pty host outlives windows, so reload reattaches rather than respawns. Two
artifacts land in workspace storage
(`~/Library/Application Support/Code/User/workspaceStorage/<hash>/state.vscdb`,
sqlite `ItemTable`):

| Key | Written | Contents |
| --- | --- | --- |
| `terminal.integrated.layoutInfo` | live, debounced 500 ms (`terminalService.ts:559-564,724-734`) | tab/split topology + persistent process ids. No titles. |
| `terminal.integrated.bufferState` | only on a reviving shutdown (`terminalService.ts:638-651,678-693`) | `ISerializedTerminalState[]`: xterm serialize output (VT sequences, scrollback) + shell-integration commands |

On macOS, window-close is explicitly excluded from the reviving path
(`terminalService.ts:685` guards with `!isMacintosh`), so `bufferState` is
effectively quit-only. Requires `terminal.integrated.enablePersistentSessions`.

---

## 2. What the extension API exposes

Stable API on the left, the RPC that backs it on the right
(`src/vs/workbench/api/common/extHost.protocol.ts`). The mapping matters because
it reveals what is already plumbed but unpublished.

| API | RPC |
| --- | --- |
| `window.terminals`, `onDidOpenTerminal`/`onDidCloseTerminal` | `$acceptTerminalOpened` / `$acceptTerminalClosed` (`:3159,3158`) |
| `activeTerminal`, `onDidChangeActiveTerminal` | `$acceptActiveTerminalChanged` |
| `Terminal.name` / `processId` / `exitStatus` | `$acceptTerminalTitleChange`, `$acceptTerminalProcessId` |
| `Terminal.state` (`isInteractedWith`, `shell`) | `$acceptTerminalInteraction`, `$acceptTerminalShellType` |
| `createTerminal`, `sendText`, `show`, `hide`, `dispose` | `$createTerminal`, `$sendText`, `$show`, `$hide`, `$dispose` (`:676-681`) |
| `Pseudoterminal` / `ExtensionTerminalOptions` | `$startExtensionTerminal`, `$acceptProcessInput/Resize/Shutdown` — the process lives in the extension; core proxies through `terminalProcessExtHostProxy.ts` |
| `shellIntegration`, execution start/end, `read()` | `ExtHostTerminalShellIntegrationShape.$shellExecution{Start,End,Data}`, `$cwdChange` (`:3187-3195`) |
| `registerTerminalLinkProvider` | `$provideLinks` / `$activateLink` |
| `EnvironmentVariableCollection` | `$initEnvironmentVariableCollections` |
| profiles / quick fixes / completions | `$createContributedProfileTerminal`, `$provideTerminalQuickFixes`, `$provideTerminalCompletions` |

Terminal change events available to extensions (all stable, `src/vscode-dts/vscode.d.ts:11174-11209`):
`onDidOpenTerminal`, `onDidCloseTerminal`, `onDidChangeActiveTerminal`,
`onDidChangeTerminalState`, `onDidChangeTerminalShellIntegration`,
`onDidStartTerminalShellExecution`, `onDidEndTerminalShellExecution` (carries
`exitCode`). **There is no output-changed event.** Command boundaries are the
finest granularity available without proposed API.

Two behaviours to know before relying on `read()`:

- `$shellExecutionData` is `Event.accumulate(instance.onData, 50ms)`
  (`src/vs/workbench/api/browser/mainThreadTerminalShellIntegration.ts:90-91`) —
  batched, and it is the **whole terminal's** byte stream between start and end,
  prompt redraws included. It is not a clean stdout capture.
- `read()` must be called immediately in the start handler or the head of the
  stream is lost (`vscode.d.ts:7975-7994`).

### Not exposed, and why it hurts

| Missing | Note |
| --- | --- |
| Buffer read | `XtermTerminal.getContentsAsText()` exists (`xtermTerminal.ts:384`, declared `terminal/browser/terminal.ts:1561`) and core's own chat tool uses it (`terminalContrib/chatAgentTools/browser/executeStrategy/{rich,basic,none}ExecuteStrategy.ts`). No API wraps it. |
| Raw data stream | Fully plumbed: `$acceptTerminalProcessData` (`:699`), opt-in via `$startSendingDataEvents` (`:691`), which even replays `instance.initialDataEvents` (`mainThreadTerminalService.ts:222-233`). Published only as proposed `onDidWriteTerminalData`, whose own dts says it will not stabilize (perf, issue #78502). |
| Selection | Plumbed as `$acceptTerminalSelection` (`:3168`); proposed-only as `Terminal.selection`. |
| Group/split introspection | You can create a split (`location: {parentTerminal}`) but nothing reports grouping back. |
| tty / pid ancestry | `processId` only, and it is a `Thenable`. |
| Rename | No API. Only the `workbench.action.terminal.renameWithArg` command, which acts on the **active** terminal. |
| Custom OSC handlers | OSC 633 is core's; extensions cannot register sequences. |
| Per-terminal env for foreign terminals | `EnvironmentVariableCollection.getScoped` is workspace-folder scoped (`vscode.d.ts:12994`), not per-terminal. |

Proposed-only terminal APIs: `terminalDataWriteEvent`, `terminalSelection`,
`terminalExecuteCommandEvent`, `terminalQuickFixProvider`,
`terminalCompletionProvider`, `terminalDimensions`, `terminalShellEnv`,
`terminalTitle`, `terminalRemoteResolver`, `taskExecutionTerminal`.

---

## 3. Reading terminal output: every option found

Ranked. Items 1 and 5 are what this extension uses/should use; 6 and 7 are
escape hatches with real costs.

1. **`TerminalShellExecution.read()`** — stable, no focus, per-command,
   post-hoc only. What the extension does today.
2. **`onDidExecuteTerminalCommand`** (proposed, deprecated in favour of `read()`)
   — `output: string | undefined`, documented as "the plain text shown in the
   terminal buffer… does not include raw escape sequences"
   (`vscode.proposed.terminalExecuteCommandEvent.d.ts`). Cleanest per-command read.
3. **`onDidWriteTerminalData`** (proposed, will not stabilize) — the real
   per-byte firehose.
4. **Quick-fix `outputMatch.outputLines`** (proposed) — real buffer lines, but
   only after a command finishes, only lines matching a contributed regex,
   `TerminalOutputMatcher.length` "capped at 40"
   (`vscode.proposed.terminalQuickFixProvider.d.ts`).
5. **`workbench.action.terminal.copyLastCommandOutput` + clipboard** — **stable,
   and does not steal focus.** Registered with `registerActiveInstanceAction`
   (`terminalContrib/clipboard/browser/terminal.clipboard.contribution.ts:205`),
   which resolves `service.activeInstance` with no focus check
   (`terminalActions.ts:231-244`); `executeCommand` bypasses the `precondition`.
   Internally `CommandDetection.commands.at(-1).getOutput()` → clipboard. Requires
   command detection; clobbers the clipboard (save/restore).
6. **`selectAll` + `copySelection` + clipboard** — stable, whole buffer including
   scrollback, but `XtermTerminal.selectAll()` calls `this.raw.focus()` first
   (`xtermTerminal.ts:814-817`), so it **does** steal focus.
7. **The accessible-view text model** — surprising but real. The buffer is
   rendered into a `CodeEditorWidget` whose model is created at
   `accessible-view:accessible-view-terminal`
   (`contrib/accessibility/browser/accessibleView.ts:562,782`) with
   `isForSimpleWidget = false`. The extension-host document bridge filters only on
   size and that flag, with no scheme allowlist
   (`api/browser/mainThreadDocuments.ts:205-212`,
   `editor/common/model.ts:1618-1622`). So:

   ```ts
   await vscode.commands.executeCommand('workbench.action.terminal.focusAccessibleBuffer');
   const doc = vscode.workspace.textDocuments.find(d => d.uri.scheme === 'accessible-view');
   const text = doc?.getText();
   ```

   `BufferContentTracker` accumulates cached content + viewport, so this is the
   whole scrollback. Costs: steals focus, opens a UI overlay, and depends on an
   implementation detail that can vanish.
8. **Own the pty** — `createTerminal({ name, pty })` with `Pseudoterminal`
   (stable, `vscode.d.ts:12567,12608`). Exact and unlimited, but only for
   terminals the extension creates, and it needs a pty: bundle node-pty (core
   pins `node-pty@^1.2.0-beta.15`, `package.json:156`; an extension needs a
   prebuild matching the Electron ABI) or use `script -q /dev/null $SHELL`.
9. **`ptyhost.log` at trace level** — not an extension mechanism, but the fastest
   manual debugging path. See Section 1.

**Ruled out: terminal link providers.** `TerminalLinkContext.line`
(`vscode.d.ts:8147`) does hand you buffer text, but extension detectors are only
invoked through xterm's link service for the line under the pointer
(`TerminalExternalLinkDetector.detect` ← `terminalLinkDetectorAdapter.provideLinks(bufferLineNumber)`),
and the range-sweeping path behind "Open Detected Link" queries only the built-in
detectors (`terminalLinkManager.ts:353-367`, `_standardLinkProviders`). There is
no way to force a sweep, so no passive harvest.

---

## 4. The cmux control protocol (what this extension implements)

### Transport and framing

Unix socket, line oriented. Client writes one newline-terminated command, reads
until it has one complete line back. Requests are v2 JSON envelopes:

```
→ {"id":<any>,"method":"<name>","params":{…}}\n
← {"id":<echoed>,"ok":true,"result":{…}}\n
← {"id":<echoed>,"ok":false,"error":{"code":"…","message":"…"}}\n
```

`Packages/macOS/CmuxControlSocket/Sources/CmuxControlSocket/Wire/ControlRequestParser.swift`,
`…/ControlResponseEncoder.swift`. A missing `id` encodes as `null`. Newlines in
payloads are escaped so a reply is always exactly one line.

**No handshake.** `CLI/cmux.swift#connectOnce` stats the path, requires
`S_IFSOCK` and `st_uid == getuid()`, connects, writes. That is the entire
ceremony. cmux additionally checks peer process ancestry server-side
(`Transport/SocketClientAuthorization.swift`); this extension deliberately does
not, because a VS Code window has no cmux process tree to descend from.

**Capability envelope.** Terminals created by cmux carry
`CMUX_SOCKET_CAPABILITY`, and the CLI then prefixes commands with
`_cmux_capability_v1 <token> ` (`Transport/SocketClientCapabilityCommand.swift`,
`SocketClientCapabilityEnvelope.swift`). Strip and discard it.

**Reply acceptance.** The client stops reading when the buffer satisfies
`isCompleteSingleLineResponse` (`CLI/cmux.swift:1818-1840`): contains a newline,
trims to a single line, and is one of `OK`, `PONG`, `OK …`, `ERROR:…`, or
parseable JSON. `test/client.ts` is a direct port — a reply the tests accept is a
reply the real CLI accepts. `sendV2` also short-circuits on a raw `ERROR:` prefix
before JSON parsing, which is how you surface protocol-level refusals.

### Socket paths

cmux's own resolution order (`CLI/CLISocketPathResolver.swift`):
`~/.local/state/cmux/cmux.sock`, `/tmp/cmux.sock`,
`~/.local/state/cmux/cmux-<uid>.sock`, `/tmp/cmux-<uid>.sock`, plus a
`cmux-debug-*.sock` scan for dev builds; `CMUX_SOCKET_PATH` (and deprecated
`CMUX_SOCKET`) override. It prefers paths that currently accept connections.

This extension deliberately defaults **outside** that set
(`~/.local/state/vscode-term-cli/vscode-term.sock`) so both servers can coexist;
point the CLI at it with `CMUX_SOCKET_PATH` or `cmux --socket`.

### Handles

Every object reports both a UUID-shaped `id` and a `kind:N` `ref`
(`Wire/ControlHandleRegistry.swift`, `ControlHandleKind.swift`). The CLI accepts a
UUID, a ref, or a list index — it resolves refs/indexes by calling `workspace.list`
/ `pane.list` / `surface.list` / `system.identify`, so both fields must be present
and stable. Ordinals are never reused. `tab:N` is an alias for `surface:N`.

### Methods this extension implements

`system.{ping,capabilities,identify,tree}`, `window.{list,current}`,
`workspace.{list,current,create,close,select,rename}`,
`pane.{list,surfaces,create,focus}`,
`surface.{list,current,create,split,close,focus,send_text,send_key,read_text}`,
plus the v1 text command `ping` → `PONG` (cmux's own launch probe uses it).
Unknown v2 method → `{"code":"method_not_found","message":"Unknown method"}`
(`Sources/TerminalController.swift:1555`).

Payload shapes were copied field-for-field from cmux's coordinator; the ones the
CLI actually parses:

- `workspace.list` → `{window_id, window_ref, workspaces:[{id,ref,index,title,selected,remote,current_directory,…}]}`
  (`Coordinator/Workspace/ControlCommandCoordinator+Workspace.swift:70-165`)
- `pane.list` → `{workspace_id, workspace_ref, panes:[{id,ref,index,focused,surface_ids,surface_refs,selected_surface_id,surface_count}], window_id, window_ref, container_frame}`
  (`Coordinator/Pane/ControlCommandCoordinator+Pane.swift:124-179`)
- `surface.list` → `{workspace_id, workspace_ref, surfaces:[{id,ref,index,type,title,focused,pane_id,pane_ref,…}], window_id, window_ref}`
  (`Coordinator/Surface/ControlCommandCoordinator+Surface.swift:150-192`)
- `surface.read_text` → the CLI prints `result.text` (`CLI/cmux.swift:5295`)
- creates/sends echo the full `{window,workspace,pane,surface}_{id,ref}` block so
  the CLI can print `OK <ref>` (`v2OKSummary`, `CLI/cmux.swift:18317`);
  `queued: true` appends a "queued" note (`v2SendSummary`, `:18330`)
- `system.capabilities` → `{protocol:"cmux-socket", version:2, socket_path, access_mode, capabilities, methods:[…]}`
  (`Sources/TerminalController.swift:2887-2895`)

Routing precedence for a target: explicit `window_id` wins outright and a
present-but-unresolvable `window_id` resolves to **no target** (not a fallback);
then group, workspace, surface, pane; then the caller's own window
(`Coordinator/ControlRoutingSelectors.swift`).

Error codes in use: `invalid_params`, `not_found`, `unavailable`,
`internal_error`, `method_not_found`, `invalid_request`, `parse_error`,
`permission_denied` (ours).

### Events: `events.stream`

cmux has a full reconnectable event protocol (`docs/events.md`, 383 lines).
One JSON frame per line on a connection that `events.stream` takes over: first
frame `ack`, then bounded replay, then live events and heartbeats. Monotonic
process-local `seq` plus a `boot_id`; resume with `after_seq`; `resume.gap` when
the cursor predates the retained buffer (4096 events) or the process restarted;
frames capped at 16 KiB with `payload_truncated`; a subscriber that falls behind
1024 queued events is dropped with `slow_consumer`. Mirrored to
`~/.cmuxterm/events.jsonl`.

**Critical for this project: the catalog has no output event.** It covers
`window.*`, `workspace.*`, `pane.*`, `surface.{created,selected,focused,closed,moved,reordered,action,input_sent,key_sent}`,
`sidebar.*`, `notification.*`, `feed.*`, `agent.hook.*`. Nothing content-derived —
cmux owns the xterm buffer and still does not publish output events. So the VS
Code limitation (Section 2) costs no protocol compatibility.

The only place cmux watches output is Agent Hibernation, internally: it samples
the last lines and a process fingerprint and requires them unchanged through a
~60 s confirmation window (`docs/agent-hooks.md`).

### Agent hooks: how cmux learns an agent is done

It does not watch terminals. The agent calls in. cmux's Claude integration is a
wrapper that injects Claude Code hooks; hook commands shell out to the `cmux`
CLI, which writes to the same socket, and cmux republishes them as
`agent.hook.<HookEventName>` / `feed.item.*`. Mapping
(`CLI/CMUXCLI+AgentHookCatalog.swift:13-40`):

```
SessionStart → session-start    UserPromptSubmit → prompt-submit
Stop         → stop             Notification     → notification
SessionEnd   → session-end      PostToolUse      → PushNotification bridge
PermissionRequest → Feed approval flow
```

Targeting precedence: hook session store
(`~/.cmuxterm/claude-hook-sessions.json`, session id → workspace/surface/cwd/pid/lifecycle)
→ caller TTY → live `CMUX_WORKSPACE_ID` env → `identify` fallback
(`CLI/CMUXCLI+ClaudeHookWorkspaceRouting.swift:8,48`; `caller_tty` is a real
`system.identify` param, `Sources/TerminalController.swift:2954`). cmux suppresses
raw OSC desktop notifications from hook-integrated surfaces so the `PostToolUse`
bridge is not duplicated, and mirrors the tool's own `tool_response.localSent`
(`CLI/CMUXCLI+ClaudePushNotificationHook.swift:14-24`).

**Design lesson to preserve:** for "turn finished" / "needs attention", the
process inside the terminal notifies the supervisor over the socket. Nobody
scrapes the buffer.

---

## 5. Claude Code's own VS Code integration

Read from the CLI binary. Relevant as precedent for discovery, auth and push
notifications — **not** for terminals (see the end of this section).

**Discovery.** `$CLAUDE_CONFIG_DIR/ide/<port>.lock`, default `~/.claude/ide/`.
The filename is the port. Contents:

```jsonc
{ "pid": 12345, "ideName": "Visual Studio Code", "transport": "ws",
  "runningInWindows": false, "authToken": "…",
  "workspaceFolders": ["/home/u/src/api"] }
```

Non-JSON contents fall back to newline-separated workspace folders. Candidates
across all lock dirs are `stat`ed and sorted by **mtime descending**. WSL also
searches `%USERPROFILE%\.claude\ide` and scans `/mnt/c/Users/*/.claude/ide`.

**Liveness/GC before selection.** `process.kill(pid, 0)` when `pid` is present,
otherwise (and always on WSL) a 500 ms TCP connect probe; dead or unreadable
lockfiles are unlinked. Then it polls up to 30 s for exactly one valid candidate.

**Selection.** `CLAUDE_CODE_SSE_PORT` matching a lockfile's port wins with no
further checks — that is how an extension pins a CLI launched in its own terminal
to its own window. Otherwise a `workspaceFolders` entry must contain the CLI's
NFC-normalized cwd. `CLAUDE_CODE_IDE_SKIP_VALID_CHECK` bypasses validation. It
also memoizes ancestors of `process.ppid` (up to 10 levels). Auto-connect gating:
`autoConnectIde` setting, a recognized IDE terminal, `CLAUDE_CODE_SSE_PORT` set,
or `CLAUDE_CODE_AUTO_CONNECT_IDE=true`; `=false` hard-disables. Also
`CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL`, `CLAUDE_CODE_IDE_HOST_OVERRIDE`.

**Transport.** `ws://127.0.0.1:<port>`, MCP, header
`X-Claude-Code-Ide-Authorization: <authToken>`. Registered as an MCP server named
`ide` (hence `mcp__ide__*`). CLI-side config kinds: `ws-ide {url, ideName,
authToken?, ideRunningInWindows?, timeout?, role}` and legacy `sse-ide`.

**Message set, both directions:**

| Direction | Message | Kind | Payload |
| --- | --- | --- | --- |
| CLI → IDE | `openDiff`, `openFile`, `closeTab`/`close_tab`, `closeAllDiffTabs`, `getDiagnostics` | tools | — |
| CLI → IDE | `ide_connected` | notification | `{pid}`, sent right after the MCP handshake |
| IDE → CLI | `selection_changed` | notification | `{selection:{start:{line,character},end:{…}}\|null, text?, filePath?}` |
| IDE → CLI | `at_mentioned` | notification | `{filePath, lineStart?, lineEnd?}` → becomes `@path#L3-9` |

**No terminal surface.** Checked the binary for `openTerminal`,
`getTerminalOutput`, `runInTerminal`, `terminal_output`: zero hits (also zero for
`executeCode`, `getOpenEditors`, `getCurrentSelection`, `saveDocument`). Claude
Code *is* the process in the terminal, so the extension only supplies editor
context. Do not go looking there for terminal-reading prior art.

---

## 6. Design decisions in this extension (do not silently reverse)

| Decision | Rationale |
| --- | --- |
| One terminal = one workspace + one pane + one surface | VS Code terminals are flat. Making every handle kind resolve to the same terminal is what makes bare `cmux send`, `--workspace` and `--surface` all address what the user expects. |
| Ordinals aligned across kinds (`syncRefs` in `dispatch.ts`) | cmux mints lazily per payload and can leave an object as `workspace:2` but `surface:5`. Aligning is friendlier and nothing in the CLI depends on cmux's laziness. |
| Default socket path outside cmux's set | Sharing `~/.local/state/cmux/cmux.sock` would make two servers race and the CLI reach whichever bound last. |
| `-<pid>` fallback path for extra windows | Each VS Code window is its own extension host, so the second window cannot have the primary path. |
| `focus` defaults to false on create; only `select`/`focus` verbs move focus | cmux's own socket policy: "Socket/CLI commands must not steal macOS app focus" (`skills/cmux-socket-policy/SKILL.md`). |
| `read_text` returns `unavailable` with a reason instead of `""` | An empty string reads as "the terminal is empty", which is a lie. |
| `sendText(text, false)` — never append a newline | The CLI already converts `cmux send "cmd\n"` into a real newline (`unescapeSendText`), and `send_key` sequences must not gain one. |
| `process_id` always `null` | `Terminal.processId` is a promise; reporting it would make every listing async. |
| Protocol core is decoupled from VS Code behind `TerminalHost` | Lets the whole wire surface be tested headlessly over a real Unix socket. Keep it that way. |

---

## 7. Known gaps and how they would be closed

| Gap | Closure |
| --- | --- |
| `read_text` needs shell integration | Layer fallbacks: `copyLastCommandOutput` + clipboard (no focus), then an opt-in accessible-view/select-all mode for full scrollback, then `pty: true` terminals we own. Section 3. |
| No push notifications | Implement `events.stream` with cmux's frame shapes; map the seven stable VS Code events. Shell-execution start/end need new names (`surface.command.started/finished`) since cmux has no equivalent — advertise them in `system.capabilities` so clients can feature-detect. |
| Hooks cannot address a terminal | Inject `CMUX_SOCKET_PATH` + per-terminal `CMUX_WORKSPACE_ID`/`CMUX_SURFACE_ID` into terminals we create; `context.environmentVariableCollection` for `CMUX_SOCKET_PATH` in terminals we did not (per-terminal ids cannot go through it — `getScoped` is workspace-folder scoped). |
| No `caller_tty` equivalent | Accept a caller pid, walk the `ppid` chain, match against each `Terminal.processId`. |
| Multi-window discovery is guesswork | Adopt Claude Code's lockfile pattern: a dir of `<name>.lock` files carrying `{pid, socketPath, windowTitle, workspaceFolders}`; clients pick the window whose folders contain their cwd. Add `kill(pid,0)` GC. |
| Socket has no token | Put an `authToken` in that 0600 lockfile and require it on connect. Currently uid-gating is the only control, and unlike cmux we cannot check ancestry. |
| `rename` steals focus | Unavoidable: no rename API, only `renameWithArg` on the active terminal. Documented. |

---

## 8. Project state

```
src/protocol.ts    wire format: framing, capability envelope, parse errors, param readers
src/handles.ts     kind:N ref registry (cmux ControlHandleRegistry semantics)
src/host.ts        TerminalHost interface — the only seam to VS Code
src/dispatch.ts    the v2 method table; SUPPORTED_METHODS; key-name mapping
src/server.ts      Unix socket listener, line framing, v1 ping, stale-socket reclaim
src/socketPath.ts  path resolution (~ and $XDG_STATE_HOME)
src/vscodeHost.ts  the only file importing 'vscode'; output capture lives here
src/text.ts        tailLines + stripAnsi
src/extension.ts   activation, settings, commands, status bar
test/              36 tests: real Unix socket, fake host, CLI-accurate client framing
scripts/term-cli.mjs  dependency-free client for the same socket
```

```bash
npm install
npm run compile   # tsc → out/
npm test          # tsc → out-test/ then node --test; no VS Code needed
```

Settings: `termCli.{enabled,socketPath,captureOutput,captureLimit,allowCreate,allowSend}`.

Repository intent: `aiherd-dev/vscode-term-cli`. The work was staged on
`elazarl/clogstash` branch `claude/vscode-mac-terminal-access-2tsi73` under
`vscode-term-cli/` because that session could not attach a cross-owner repo.
Extract with `git subtree split -P vscode-term-cli -b vscode-term-cli-only`.

### Invariants a change must not break

1. Exactly one line plus `\n` per request, and nothing unsolicited on the socket.
2. Every object carries both a UUID-shaped `id` and a `kind:N` `ref`.
3. A reply must satisfy `isCompleteSingleLineResponse` (port in `test/client.ts`).
4. Non-focus verbs must not move focus.
5. `dispatch.ts` must not import `vscode`.
6. Unsupported requests fail with a cmux error code, never a silent success.
