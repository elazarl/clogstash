/**
 * The only file that touches the VS Code API.
 *
 * Terminal identity: `vscode.Terminal` objects are the identity, tracked in a
 * Map keyed by an internal string so ids survive renames and reordering. Each
 * terminal gets three UUIDs (workspace/pane/surface) because the cmux protocol
 * addresses those as separate kinds; see `dispatch.ts` for the mapping.
 *
 * Reading output: VS Code exposes no API for a terminal's buffer, so
 * `readText` is served from a per-terminal capture buffer fed by shell
 * integration (`onDidStartTerminalShellExecution` + `execution.read()`). Only
 * output from commands shell integration reports is ever captured.
 */

import * as vscode from 'vscode';

import { newId } from './handles';
import type {
  CreateTerminalOptions,
  ReadTextOptions,
  ReadTextResult,
  TerminalHost,
  TerminalRecord,
} from './host';
import { stripAnsi, tailLines } from './text';

interface Entry {
  readonly key: string;
  readonly terminal: vscode.Terminal;
  readonly workspaceId: string;
  readonly paneId: string;
  readonly surfaceId: string;
  readonly createdSeq: number;
  requestedCwd?: string;
  initialCommand?: string;
  exitCode?: number;
  capture: string;
  captureTruncated: boolean;
  /** True once we have seen any shell-integration execution for this terminal. */
  sawExecution: boolean;
}

export interface VSCodeHostOptions {
  readonly captureOutput: () => boolean;
  readonly captureLimit: () => number;
  readonly log: (message: string) => void;
}

export class VSCodeTerminalHost implements TerminalHost, vscode.Disposable {
  private readonly entries = new Map<string, Entry>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly id = newId();
  private nextKey = 1;
  private nextSeq = 1;

  constructor(private readonly options: VSCodeHostOptions) {
    for (const terminal of vscode.window.terminals) {
      this.track(terminal);
    }

    this.disposables.push(
      vscode.window.onDidOpenTerminal((terminal) => this.track(terminal)),
      vscode.window.onDidCloseTerminal((terminal) => {
        const entry = this.entryFor(terminal);
        if (entry !== undefined) {
          entry.exitCode = terminal.exitStatus?.code ?? 0;
        }
      }),
      vscode.window.onDidStartTerminalShellExecution((event) => {
        void this.capture(event);
      })
    );
  }

  dispose(): void {
    for (const disposable of this.disposables.splice(0)) {
      disposable.dispose();
    }
  }

  // --- identity ----------------------------------------------------------

  windowId(): string {
    return this.id;
  }

  windowTitle(): string {
    const folders = vscode.workspace.workspaceFolders;
    if (vscode.workspace.name !== undefined) {
      return vscode.workspace.name;
    }
    return folders?.[0]?.name ?? 'Visual Studio Code';
  }

  windowIsKey(): boolean {
    return vscode.window.state.focused;
  }

  // --- listing -----------------------------------------------------------

  list(): TerminalRecord[] {
    // Report in VS Code's own terminal order, with any terminal we still know
    // about but VS Code has forgotten dropped.
    const live = new Map<vscode.Terminal, Entry>();
    for (const entry of this.entries.values()) {
      live.set(entry.terminal, entry);
    }
    const ordered: Entry[] = [];
    for (const terminal of vscode.window.terminals) {
      const entry = live.get(terminal) ?? this.track(terminal);
      ordered.push(entry);
    }
    for (const [key, entry] of [...this.entries]) {
      if (!ordered.includes(entry)) {
        this.entries.delete(key);
      }
    }
    const active = vscode.window.activeTerminal;
    return ordered.map((entry) => this.toRecord(entry, entry.terminal === active));
  }

  find(key: string): TerminalRecord | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) {
      return undefined;
    }
    return this.toRecord(entry, entry.terminal === vscode.window.activeTerminal);
  }

  active(): TerminalRecord | undefined {
    const terminal = vscode.window.activeTerminal;
    if (terminal === undefined) {
      return undefined;
    }
    const entry = this.entryFor(terminal) ?? this.track(terminal);
    return this.toRecord(entry, true);
  }

  // --- mutation ----------------------------------------------------------

  async create(options: CreateTerminalOptions): Promise<TerminalRecord> {
    const parent =
      options.splitFromKey !== undefined ? this.entries.get(options.splitFromKey) : undefined;

    const terminalOptions: vscode.TerminalOptions = {
      name: options.name,
      cwd: options.cwd,
      env: options.env,
      isTransient: false,
    };
    if (parent !== undefined) {
      terminalOptions.location = { parentTerminal: parent.terminal };
    }

    const terminal = vscode.window.createTerminal(terminalOptions);
    const entry = this.track(terminal);
    entry.requestedCwd = options.cwd;

    // Show even when not focusing: an unshown terminal has no PTY yet, so
    // sendText would be buffered until something reveals it.
    terminal.show(options.focus !== true);

    if (options.command !== undefined) {
      entry.initialCommand = options.command;
      terminal.sendText(options.command, true);
    }
    return this.toRecord(entry, terminal === vscode.window.activeTerminal);
  }

  show(key: string, preserveFocus: boolean): void {
    this.entries.get(key)?.terminal.show(preserveFocus);
  }

  close(key: string): void {
    this.entries.get(key)?.terminal.dispose();
  }

  /**
   * VS Code has no API to rename an existing terminal, only the
   * `renameWithArg` command, which acts on the active terminal. So this focuses
   * the target first — the one place a non-focus verb moves focus, and the
   * reason `workspace.rename` is documented as focus-stealing.
   */
  async rename(key: string, name: string): Promise<void> {
    const entry = this.entries.get(key);
    if (entry === undefined) {
      throw new Error('Terminal not found');
    }
    entry.terminal.show(false);
    await vscode.commands.executeCommand('workbench.action.terminal.renameWithArg', { name });
  }

  sendText(key: string, text: string): void {
    const entry = this.entries.get(key);
    if (entry === undefined) {
      throw new Error('Terminal not found');
    }
    // addNewLine: false — the caller's bytes are the whole payload. The cmux
    // CLI already turns a trailing `\n` in `cmux send "cmd\n"` into a real
    // newline, and send_key sequences must not gain one.
    entry.terminal.sendText(text, false);
  }

  readText(key: string, options: ReadTextOptions): ReadTextResult {
    const entry = this.entries.get(key);
    if (entry === undefined) {
      return { available: false, reason: 'Terminal not found' };
    }
    if (!this.options.captureOutput()) {
      return {
        available: false,
        reason: 'Output capture is disabled (termCli.captureOutput)',
      };
    }
    if (!entry.sawExecution) {
      return {
        available: false,
        reason:
          entry.terminal.shellIntegration === undefined
            ? 'No output captured: shell integration is not active for this terminal. VS Code exposes no API for reading the terminal buffer, so only shell-integration output can be returned.'
            : 'No output captured yet: nothing has run in this terminal since the extension started watching it.',
      };
    }

    let text = options.raw === true ? entry.capture : stripAnsi(entry.capture);
    if (options.lines !== undefined) {
      text = tailLines(text, options.lines);
    }
    return { available: true, text, truncated: entry.captureTruncated };
  }

  // --- internals ---------------------------------------------------------

  private track(terminal: vscode.Terminal): Entry {
    const existing = this.entryFor(terminal);
    if (existing !== undefined) {
      return existing;
    }
    const entry: Entry = {
      key: `t${this.nextKey++}`,
      terminal,
      workspaceId: newId(),
      paneId: newId(),
      surfaceId: newId(),
      createdSeq: this.nextSeq++,
      capture: '',
      captureTruncated: false,
      sawExecution: false,
    };
    this.entries.set(entry.key, entry);
    return entry;
  }

  private entryFor(terminal: vscode.Terminal): Entry | undefined {
    for (const entry of this.entries.values()) {
      if (entry.terminal === terminal) {
        return entry;
      }
    }
    return undefined;
  }

  private toRecord(entry: Entry, focused: boolean): TerminalRecord {
    const record: TerminalRecord = {
      key: entry.key,
      workspaceId: entry.workspaceId,
      paneId: entry.paneId,
      surfaceId: entry.surfaceId,
      name: entry.terminal.name,
      focused,
      cwd: entry.terminal.shellIntegration?.cwd?.fsPath,
      requestedCwd: entry.requestedCwd,
      initialCommand: entry.initialCommand,
      exitCode: entry.exitCode ?? entry.terminal.exitStatus?.code,
    };
    // processId is a Thenable; surfacing it would make every list async, so it
    // is intentionally left out of the record and reported as null on the wire.
    return record;
  }

  private async capture(event: vscode.TerminalShellExecutionStartEvent): Promise<void> {
    if (!this.options.captureOutput()) {
      return;
    }
    const entry = this.entryFor(event.terminal) ?? this.track(event.terminal);
    entry.sawExecution = true;

    const commandLine = event.execution.commandLine.value;
    if (commandLine.length > 0) {
      this.append(entry, `${commandLine}\n`);
    }
    try {
      // read() must be called immediately or the head of the stream is lost;
      // this handler is that immediate call site.
      for await (const chunk of event.execution.read()) {
        this.append(entry, chunk);
      }
    } catch (error) {
      this.options.log(`output capture ended for ${entry.terminal.name}: ${describe(error)}`);
    }
  }

  private append(entry: Entry, chunk: string): void {
    const limit = Math.max(1000, Math.trunc(this.options.captureLimit()));
    entry.capture += chunk;
    if (entry.capture.length > limit) {
      entry.capture = entry.capture.slice(entry.capture.length - limit);
      entry.captureTruncated = true;
    }
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
