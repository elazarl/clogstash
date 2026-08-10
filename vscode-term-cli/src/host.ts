/**
 * The seam between the control protocol and VS Code.
 *
 * `Dispatcher` only ever talks to a `TerminalHost`, so the whole protocol
 * surface is testable headlessly (see `test/`) and the VS Code API lives in
 * exactly one file (`vscodeHost.ts`).
 */

/** How a terminal appears on the wire. One terminal is one workspace/pane/surface. */
export interface TerminalRecord {
  /** Host-internal stable key. Never leaves the process. */
  readonly key: string;
  /** UUID reported as `workspace_id`. */
  readonly workspaceId: string;
  /** UUID reported as `pane_id`. */
  readonly paneId: string;
  /** UUID reported as `surface_id` / `tab_id`. */
  readonly surfaceId: string;
  readonly name: string;
  /** Whether this is the window's active terminal. */
  readonly focused: boolean;
  /** Shell-integration cwd, when known. */
  readonly cwd?: string;
  /** cwd this terminal was created with, when we created it. */
  readonly requestedCwd?: string;
  /** Command this terminal was created with, when we created it. */
  readonly initialCommand?: string;
  readonly processId?: number;
  /** Set once the shell exits. */
  readonly exitCode?: number;
}

export interface CreateTerminalOptions {
  readonly name?: string;
  readonly cwd?: string;
  /** Sent to the shell (with a trailing newline) once the terminal exists. */
  readonly command?: string;
  readonly env?: Record<string, string>;
  /** Focus the new terminal. Defaults to false: automation must not steal focus. */
  readonly focus?: boolean;
  /** Split from this terminal instead of opening a standalone one. */
  readonly splitFromKey?: string;
}

export interface ReadTextOptions {
  /** Return only the last N lines. */
  readonly lines?: number;
  /** Keep escape sequences instead of stripping them. */
  readonly raw?: boolean;
}

export type ReadTextResult =
  | { readonly available: true; readonly text: string; readonly truncated: boolean }
  | { readonly available: false; readonly reason: string };

export interface TerminalHost {
  /** UUID reported as `window_id`. */
  windowId(): string;
  windowTitle(): string;
  /** Whether this window is focused, best effort. */
  windowIsKey(): boolean;
  /** Terminals in creation order. */
  list(): TerminalRecord[];
  find(key: string): TerminalRecord | undefined;
  /** The window's active terminal, if any. */
  active(): TerminalRecord | undefined;
  create(options: CreateTerminalOptions): Promise<TerminalRecord>;
  show(key: string, preserveFocus: boolean): void;
  close(key: string): void;
  rename(key: string, name: string): Promise<void>;
  sendText(key: string, text: string): void;
  readText(key: string, options: ReadTextOptions): ReadTextResult;
}
