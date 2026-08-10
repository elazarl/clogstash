# Changelog

## 0.1.0

Initial release.

- cmux-compatible v2 control socket (newline-delimited JSON) plus the v1 `ping` probe.
- List terminals (`workspace.list`, `pane.list`, `surface.list`, `system.tree`).
- Create terminals (`workspace.create`, `pane.create`, `surface.create`, `surface.split`)
  with `cwd`, `title`, `command` and `workspace_env`.
- Send input (`surface.send_text`, `surface.send_key` with cmux's key names).
- Read output (`surface.read_text`) from shell-integration capture.
- Close, focus and rename terminals.
- `scripts/term-cli.mjs`: dependency-free client for the same socket.
