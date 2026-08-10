/**
 * Where the control socket lives.
 *
 * The default deliberately does NOT collide with cmux's own socket
 * (`~/.local/state/cmux/cmux.sock`): if cmux is installed, both servers would
 * fight for one path and the CLI would reach whichever bound last. Point the
 * CLI here explicitly instead:
 *
 *     export CMUX_SOCKET_PATH=~/.local/state/vscode-term-cli/vscode-term.sock
 *     cmux workspace list
 *
 * or per-invocation with `cmux --socket <path> ...`.
 *
 * The directory follows the same XDG-ish state convention cmux uses
 * (`CmuxStateDirectory` -> `~/.local/state/cmux`), so `XDG_STATE_HOME` is
 * honored when set.
 */

import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

export const SOCKET_FILE_NAME = 'vscode-term.sock';
export const STATE_DIR_NAME = 'vscode-term-cli';

/** Expands a leading `~` and makes the path absolute. */
export function expandPath(raw: string, home = homedir()): string {
  const trimmed = raw.trim();
  if (trimmed === '~') {
    return home;
  }
  if (trimmed.startsWith('~/')) {
    return join(home, trimmed.slice(2));
  }
  return isAbsolute(trimmed) ? trimmed : join(home, trimmed);
}

export function defaultSocketPath(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir()
): string {
  const stateHome = env.XDG_STATE_HOME?.trim();
  const base =
    stateHome !== undefined && stateHome.length > 0
      ? expandPath(stateHome, home)
      : join(home, '.local', 'state');
  return join(base, STATE_DIR_NAME, SOCKET_FILE_NAME);
}

/** Resolves the configured path, falling back to the default when unset. */
export function resolveSocketPath(
  configured: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  home = homedir()
): string {
  const trimmed = configured?.trim();
  if (trimmed === undefined || trimmed.length === 0) {
    return defaultSocketPath(env, home);
  }
  return expandPath(trimmed, home);
}
