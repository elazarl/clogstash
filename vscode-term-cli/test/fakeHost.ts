import { newId } from '../src/handles';
import type {
  CreateTerminalOptions,
  ReadTextOptions,
  ReadTextResult,
  TerminalHost,
  TerminalRecord,
} from '../src/host';
import { tailLines } from '../src/text';

interface FakeTerminal {
  key: string;
  workspaceId: string;
  paneId: string;
  surfaceId: string;
  name: string;
  requestedCwd?: string;
  initialCommand?: string;
  exitCode?: number;
  output: string;
  closed: boolean;
  splitFrom?: string;
}

/** A TerminalHost that records what the dispatcher asked it to do. */
export class FakeHost implements TerminalHost {
  readonly terminals: FakeTerminal[] = [];
  readonly sent: Array<{ key: string; text: string }> = [];
  readonly shown: Array<{ key: string; preserveFocus: boolean }> = [];
  readonly renamed: Array<{ key: string; name: string }> = [];
  activeKey: string | undefined;
  captureAvailable = true;

  private readonly id = newId();
  private nextKey = 1;

  constructor(names: string[] = []) {
    for (const name of names) {
      this.push(name);
    }
    this.activeKey = this.terminals[0]?.key;
  }

  push(name: string): FakeTerminal {
    const terminal: FakeTerminal = {
      key: `t${this.nextKey++}`,
      workspaceId: newId(),
      paneId: newId(),
      surfaceId: newId(),
      name,
      output: '',
      closed: false,
    };
    this.terminals.push(terminal);
    return terminal;
  }

  windowId(): string {
    return this.id;
  }

  windowTitle(): string {
    return 'fake-window';
  }

  windowIsKey(): boolean {
    return true;
  }

  list(): TerminalRecord[] {
    return this.terminals.filter((t) => !t.closed).map((t) => this.toRecord(t));
  }

  find(key: string): TerminalRecord | undefined {
    const terminal = this.terminals.find((t) => t.key === key && !t.closed);
    return terminal === undefined ? undefined : this.toRecord(terminal);
  }

  active(): TerminalRecord | undefined {
    return this.activeKey === undefined ? undefined : this.find(this.activeKey);
  }

  async create(options: CreateTerminalOptions): Promise<TerminalRecord> {
    const terminal = this.push(options.name ?? `terminal-${this.terminals.length + 1}`);
    terminal.requestedCwd = options.cwd;
    terminal.initialCommand = options.command;
    terminal.splitFrom = options.splitFromKey;
    if (options.command !== undefined) {
      this.sent.push({ key: terminal.key, text: `${options.command}\n` });
    }
    if (options.focus === true) {
      this.activeKey = terminal.key;
    }
    return this.toRecord(terminal);
  }

  show(key: string, preserveFocus: boolean): void {
    this.shown.push({ key, preserveFocus });
    this.activeKey = key;
  }

  close(key: string): void {
    const terminal = this.terminals.find((t) => t.key === key);
    if (terminal !== undefined) {
      terminal.closed = true;
    }
  }

  async rename(key: string, name: string): Promise<void> {
    const terminal = this.terminals.find((t) => t.key === key);
    if (terminal === undefined) {
      throw new Error('Terminal not found');
    }
    terminal.name = name;
    this.renamed.push({ key, name });
  }

  sendText(key: string, text: string): void {
    this.sent.push({ key, text });
  }

  readText(key: string, options: ReadTextOptions): ReadTextResult {
    const terminal = this.terminals.find((t) => t.key === key);
    if (terminal === undefined) {
      return { available: false, reason: 'Terminal not found' };
    }
    if (!this.captureAvailable) {
      return { available: false, reason: 'shell integration not active' };
    }
    const text =
      options.lines === undefined ? terminal.output : tailLines(terminal.output, options.lines);
    return { available: true, text, truncated: false };
  }

  private toRecord(terminal: FakeTerminal): TerminalRecord {
    return {
      key: terminal.key,
      workspaceId: terminal.workspaceId,
      paneId: terminal.paneId,
      surfaceId: terminal.surfaceId,
      name: terminal.name,
      focused: terminal.key === this.activeKey,
      requestedCwd: terminal.requestedCwd,
      initialCommand: terminal.initialCommand,
      exitCode: terminal.exitCode,
    };
  }
}
