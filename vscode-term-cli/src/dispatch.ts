/**
 * The v2 method table.
 *
 * Payload keys and error codes are copied from cmux's coordinator so the stock
 * `cmux` CLI parses our replies: it reads `workspaces[].{id,ref,index,title,
 * selected,remote}`, `panes[].{id,ref,surface_count,focused}`,
 * `surfaces[].{id,ref,index,type,title,focused}`, `result.text` for
 * read-screen, and `workspace_ref`/`workspace_id` for create.
 *
 * Model mapping — VS Code terminals are a flat list, so each terminal is
 * reported as one workspace containing one pane containing one surface. Every
 * handle kind therefore resolves to the same terminal, which is what makes
 * `cmux send --workspace ...`, `--surface ...` and bare `cmux send` all work.
 */

import { HandleRegistry, type HandleKind } from './handles';
import type { TerminalHost, TerminalRecord } from './host';
import {
  boolean as readBoolean,
  err,
  firstTrimmedString,
  ok,
  orNull,
  positiveInteger,
  rawString,
  stringMap,
  trimmedString,
  type ControlCallResult,
  type ControlRequest,
  type JsonObject,
  type JsonValue,
} from './protocol';

export interface DispatcherOptions {
  readonly socketPath: () => string;
  readonly allowCreate: () => boolean;
  readonly allowSend: () => boolean;
  readonly version: string;
}

/** Methods this server implements, in the shape `system.capabilities` reports. */
export const SUPPORTED_METHODS: readonly string[] = [
  'pane.create',
  'pane.focus',
  'pane.list',
  'pane.surfaces',
  'surface.close',
  'surface.create',
  'surface.current',
  'surface.focus',
  'surface.list',
  'surface.read_text',
  'surface.send_key',
  'surface.send_text',
  'surface.split',
  'system.capabilities',
  'system.identify',
  'system.ping',
  'system.tree',
  'window.current',
  'window.list',
  'workspace.close',
  'workspace.create',
  'workspace.current',
  'workspace.list',
  'workspace.rename',
  'workspace.select',
];

/**
 * Named keys accepted by `surface.send_key`, mapped to the bytes a shell
 * expects. Names and aliases follow cmux's
 * `TerminalSurface+Input.swift#pendingKeyEvent`.
 */
const NAMED_KEYS = new Map<string, string>([
  ['enter', '\r'],
  ['return', '\r'],
  ['tab', '\t'],
  ['backtab', '\x1b[Z'],
  ['escape', '\x1b'],
  ['esc', '\x1b'],
  ['space', ' '],
  ['backspace', '\x7f'],
  ['delete', '\x1b[3~'],
  ['del', '\x1b[3~'],
  ['forward_delete', '\x1b[3~'],
  ['up', '\x1b[A'],
  ['arrow_up', '\x1b[A'],
  ['arrowup', '\x1b[A'],
  ['down', '\x1b[B'],
  ['arrow_down', '\x1b[B'],
  ['arrowdown', '\x1b[B'],
  ['right', '\x1b[C'],
  ['arrow_right', '\x1b[C'],
  ['arrowright', '\x1b[C'],
  ['left', '\x1b[D'],
  ['arrow_left', '\x1b[D'],
  ['arrowleft', '\x1b[D'],
  ['home', '\x1b[H'],
  ['end', '\x1b[F'],
  ['pageup', '\x1b[5~'],
  ['page_up', '\x1b[5~'],
  ['pagedown', '\x1b[6~'],
  ['page_down', '\x1b[6~'],
  ['sigint', '\x03'],
  ['eof', '\x04'],
  ['sigtstp', '\x1a'],
  ['sigquit', '\x1c'],
]);

/** Resolves a key name (including `ctrl+c`, `alt+x`, `shift+tab`) to bytes. */
export function keySequence(keyName: string): string | undefined {
  const normalized = keyName.trim().toLowerCase();
  if (normalized.length === 0) {
    return undefined;
  }

  const direct = NAMED_KEYS.get(normalized);
  if (direct !== undefined) {
    return direct;
  }

  const parts = normalized.split(/[+-]/).filter((part) => part.length > 0);
  if (parts.length < 2) {
    return normalized.length === 1 ? normalized : undefined;
  }

  const base = parts[parts.length - 1];
  const modifiers = new Set(parts.slice(0, -1));
  let sequence: string | undefined;

  if (modifiers.has('ctrl') || modifiers.has('control')) {
    if (base.length === 1) {
      const code = base.toUpperCase().charCodeAt(0);
      if (code >= 64 && code <= 95) {
        // @ through _ : the classic control-code range.
        sequence = String.fromCharCode(code - 64);
      } else if (code >= 97 && code <= 122) {
        sequence = String.fromCharCode(code - 96);
      }
    }
    if (sequence === undefined) {
      return undefined;
    }
  } else if (modifiers.has('shift')) {
    sequence = base === 'tab' ? '\x1b[Z' : (NAMED_KEYS.get(base) ?? base.toUpperCase());
  } else {
    sequence = NAMED_KEYS.get(base) ?? (base.length === 1 ? base : undefined);
    if (sequence === undefined) {
      return undefined;
    }
  }

  if (modifiers.has('alt') || modifiers.has('option') || modifiers.has('meta')) {
    sequence = `\x1b${sequence}`;
  }
  return sequence;
}

const UNAVAILABLE_WINDOW = err('not_found', 'Window not found');

export class Dispatcher {
  constructor(
    private readonly host: TerminalHost,
    private readonly registry: HandleRegistry,
    private readonly options: DispatcherOptions
  ) {}

  async handle(request: ControlRequest): Promise<ControlCallResult> {
    const { method, params } = request;

    this.syncRefs();

    // An explicit window_id that names a different window resolves to no
    // target, exactly as cmux's routing precedence does.
    if (!this.windowMatches(params)) {
      return UNAVAILABLE_WINDOW;
    }

    switch (method) {
      case 'system.ping':
        return ok({ pong: true });
      case 'system.capabilities':
        return ok(this.capabilities());
      case 'system.identify':
        return ok({
          socket_path: this.options.socketPath(),
          focused: this.focusedPayload(),
          caller: null,
        });
      case 'system.tree':
        return ok(this.tree());

      case 'window.list':
        return ok({ windows: [this.windowRow()] });
      case 'window.current':
        return ok({
          window_id: this.host.windowId(),
          window_ref: this.ref('window', this.host.windowId()),
        });

      case 'workspace.list':
        return ok({
          window_id: this.host.windowId(),
          window_ref: this.ref('window', this.host.windowId()),
          workspaces: this.host.list().map((record, index) => this.workspaceRow(record, index)),
        });
      case 'workspace.current':
        return this.workspaceCurrent();
      case 'workspace.create':
      case 'pane.create':
      case 'surface.create':
      case 'surface.split':
        return this.create(method, params);
      case 'workspace.close':
      case 'surface.close':
        return this.close(params);
      case 'workspace.select':
      case 'surface.focus':
      case 'pane.focus':
        return this.focus(params);
      case 'workspace.rename':
        return this.rename(params);

      case 'pane.list':
        return this.paneList(params);
      case 'pane.surfaces':
        return this.paneSurfaces(params);

      case 'surface.list':
        return this.surfaceList(params);
      case 'surface.current':
        return this.surfaceCurrent();

      case 'surface.send_text':
        return this.sendText(params);
      case 'surface.send_key':
        return this.sendKey(params);
      case 'surface.read_text':
        return this.readText(params);

      default:
        return err('method_not_found', 'Unknown method');
    }
  }

  // --- routing -----------------------------------------------------------

  /**
   * Mints every ref a terminal needs, in terminal order, before any payload is
   * built. cmux mints lazily in payload order, which would leave a terminal as
   * `workspace:2` but `surface:5`; minting all three kinds together keeps the
   * ordinals aligned so `workspace:2`, `pane:2` and `surface:2` are one
   * terminal — the mapping the README documents.
   */
  private syncRefs(): void {
    this.registry.ensureRef('window', this.host.windowId());
    for (const record of this.host.list()) {
      this.registry.ensureRef('workspace', record.workspaceId);
      this.registry.ensureRef('pane', record.paneId);
      this.registry.ensureRef('surface', record.surfaceId);
    }
  }

  private windowMatches(params: JsonObject): boolean {
    const requested = trimmedString(params, 'window_id');
    if (requested === undefined) {
      return true;
    }
    if (requested === this.host.windowId()) {
      return true;
    }
    const resolved = this.registry.resolve(requested);
    return resolved?.kind === 'window' && resolved.id === this.host.windowId();
  }

  /**
   * Picks the terminal a request targets. Most specific selector wins
   * (surface, then pane, then workspace); with no selector at all the window's
   * active terminal is used, which is what a bare `cmux send` relies on.
   */
  private resolveTarget(
    params: JsonObject
  ): { record: TerminalRecord } | { error: ControlCallResult } {
    const selectors: Array<[HandleKind, string[]]> = [
      ['surface', ['surface_id', 'terminal_id', 'tab_id']],
      ['pane', ['pane_id']],
      ['workspace', ['workspace_id']],
    ];

    for (const [kind, keys] of selectors) {
      const handle = firstTrimmedString(params, keys);
      if (handle === undefined) {
        continue;
      }
      const record = this.recordForHandle(handle);
      if (record === undefined) {
        return {
          error: err('not_found', kind === 'workspace' ? 'Workspace not found' : 'Surface not found', {
            [`${kind}_id`]: handle,
          }),
        };
      }
      return { record };
    }

    const active = this.host.active();
    if (active === undefined) {
      const first = this.host.list()[0];
      if (first === undefined) {
        return { error: err('not_found', 'No terminals open') };
      }
      return { record: first };
    }
    return { record: active };
  }

  /** Maps any handle form (ref, or one of our three UUIDs) to its terminal. */
  private recordForHandle(handle: string): TerminalRecord | undefined {
    const resolved = this.registry.resolve(handle);
    const id = resolved?.id ?? handle.trim();
    return this.host
      .list()
      .find(
        (record) =>
          record.workspaceId === id || record.paneId === id || record.surfaceId === id
      );
  }

  private ref(kind: HandleKind, id: string | undefined): JsonValue {
    return this.registry.ensureRef(kind, id);
  }

  // --- payload builders --------------------------------------------------

  private capabilities(): JsonObject {
    return {
      protocol: 'cmux-socket',
      version: 2,
      socket_path: this.options.socketPath(),
      access_mode: 'owner',
      server: 'vscode-term-cli',
      server_version: this.options.version,
      capabilities: {
        create: this.options.allowCreate(),
        send: this.options.allowSend(),
        // VS Code exposes no API for reading the terminal buffer; read_text is
        // served from shell-integration capture only.
        read_screen: 'shell-integration',
      },
      methods: [...SUPPORTED_METHODS],
    };
  }

  private windowRow(): JsonObject {
    const windowId = this.host.windowId();
    const terminals = this.host.list();
    const active = this.host.active();
    return {
      id: windowId,
      ref: this.ref('window', windowId),
      index: 0,
      key: this.host.windowIsKey(),
      visible: true,
      title: this.host.windowTitle(),
      workspace_count: terminals.length,
      selected_workspace_id: orNull(active?.workspaceId),
      selected_workspace_ref: this.ref('workspace', active?.workspaceId),
    };
  }

  private workspaceRow(record: TerminalRecord, index: number): JsonObject {
    return {
      id: record.workspaceId,
      ref: this.ref('workspace', record.workspaceId),
      index,
      title: record.name,
      custom_title: null,
      has_custom_title: false,
      description: null,
      selected: record.focused,
      pinned: false,
      listening_ports: [],
      remote: { enabled: false },
      current_directory: orNull(record.cwd ?? record.requestedCwd),
      custom_color: null,
      latest_conversation_message: null,
      latest_submitted_message: null,
      latest_submitted_at: null,
      exit_code: orNull(record.exitCode),
    };
  }

  private paneRow(record: TerminalRecord, index: number): JsonObject {
    return {
      id: record.paneId,
      ref: this.ref('pane', record.paneId),
      index,
      focused: record.focused,
      surface_ids: [record.surfaceId],
      surface_refs: [this.ref('surface', record.surfaceId)],
      selected_surface_id: record.surfaceId,
      selected_surface_ref: this.ref('surface', record.surfaceId),
      surface_count: 1,
    };
  }

  private surfaceRow(record: TerminalRecord, index: number): JsonObject {
    return {
      id: record.surfaceId,
      ref: this.ref('surface', record.surfaceId),
      index,
      type: 'terminal',
      title: record.name,
      focused: record.focused,
      pane_id: record.paneId,
      pane_ref: this.ref('pane', record.paneId),
      index_in_pane: 0,
      selected_in_pane: true,
      requested_working_directory: orNull(record.requestedCwd),
      initial_command: orNull(record.initialCommand),
      tmux_start_command: null,
      resume_binding: null,
      process_id: orNull(record.processId),
      exit_code: orNull(record.exitCode),
    };
  }

  /** The `{window,workspace,pane,surface}_{id,ref}` block every mutation echoes. */
  private locationPayload(record: TerminalRecord): JsonObject {
    const windowId = this.host.windowId();
    return {
      window_id: windowId,
      window_ref: this.ref('window', windowId),
      workspace_id: record.workspaceId,
      workspace_ref: this.ref('workspace', record.workspaceId),
      pane_id: record.paneId,
      pane_ref: this.ref('pane', record.paneId),
      surface_id: record.surfaceId,
      surface_ref: this.ref('surface', record.surfaceId),
      type: 'terminal',
    };
  }

  private focusedPayload(): JsonValue {
    const windowId = this.host.windowId();
    const active = this.host.active();
    if (active === undefined) {
      return {
        window_id: windowId,
        window_ref: this.ref('window', windowId),
      };
    }
    return {
      ...this.locationPayload(active),
      tab_id: active.surfaceId,
      tab_ref: this.ref('surface', active.surfaceId),
      surface_type: 'terminal',
      is_browser_surface: false,
    };
  }

  private tree(): JsonObject {
    const terminals = this.host.list();
    const active = this.host.active();
    const focused = this.focusedPayload();
    return {
      focused,
      active: focused,
      caller: null,
      windows: [
        {
          ...this.windowRow(),
          workspaces: terminals.map((record, index) => ({
            id: record.workspaceId,
            ref: this.ref('workspace', record.workspaceId),
            index,
            title: record.name,
            selected: record.workspaceId === active?.workspaceId,
            panes: [
              {
                ...this.paneRow(record, 0),
                surfaces: [
                  {
                    ...this.surfaceRow(record, 0),
                    selected: true,
                  },
                ],
              },
            ],
          })),
        },
      ],
    };
  }

  // --- commands ----------------------------------------------------------

  private workspaceCurrent(): ControlCallResult {
    const terminals = this.host.list();
    const active = this.host.active() ?? terminals[0];
    if (active === undefined) {
      return err('not_found', 'No workspace selected');
    }
    const index = terminals.findIndex((record) => record.key === active.key);
    const windowId = this.host.windowId();
    return ok({
      window_id: windowId,
      window_ref: this.ref('window', windowId),
      workspace_id: active.workspaceId,
      workspace_ref: this.ref('workspace', active.workspaceId),
      workspace: this.workspaceRow(active, index < 0 ? 0 : index),
    });
  }

  private surfaceCurrent(): ControlCallResult {
    const target = this.resolveTarget({});
    if ('error' in target) {
      return target.error;
    }
    return ok({ ...this.locationPayload(target.record), title: target.record.name });
  }

  private async create(method: string, params: JsonObject): Promise<ControlCallResult> {
    if (!this.options.allowCreate()) {
      return err('permission_denied', 'Terminal creation is disabled by termCli.allowCreate');
    }

    const requestedType = trimmedString(params, 'type');
    if (requestedType !== undefined && requestedType !== 'terminal') {
      return err('invalid_params', `Unsupported surface type: ${requestedType}`, {
        type: requestedType,
        supported: ['terminal'],
      });
    }
    if (params.layout !== undefined && params.layout !== null) {
      return err('invalid_params', 'layout is not supported by vscode-term-cli');
    }

    // A split-ish verb splits from the targeted terminal; workspace.create
    // always opens a standalone terminal. `cmux new-split --workspace <ws>`
    // sends only workspace_id, so that counts as naming the parent too.
    let splitFromKey: string | undefined;
    if (method !== 'workspace.create') {
      const parentHandle = firstTrimmedString(params, [
        'surface_id',
        'tab_id',
        'pane_id',
        'workspace_id',
      ]);
      const parent =
        parentHandle !== undefined ? this.recordForHandle(parentHandle) : this.host.active();
      if (parentHandle !== undefined && parent === undefined) {
        return err('not_found', 'Surface not found', { surface_id: parentHandle });
      }
      splitFromKey = parent?.key;
    }

    const record = await this.host.create({
      name: firstTrimmedString(params, ['title', 'name']),
      cwd: firstTrimmedString(params, ['cwd', 'working_directory']),
      command: firstTrimmedString(params, ['command', 'initial_command']),
      env: stringMap(params, 'workspace_env') ?? stringMap(params, 'env'),
      focus: readBoolean(params, 'focus') ?? false,
      splitFromKey,
    });

    return ok({
      ...this.locationPayload(record),
      title: record.name,
      created: true,
    });
  }

  private close(params: JsonObject): ControlCallResult {
    const target = this.resolveTarget(params);
    if ('error' in target) {
      return target.error;
    }
    const payload = this.locationPayload(target.record);
    this.host.close(target.record.key);
    return ok({ ...payload, closed: true });
  }

  private focus(params: JsonObject): ControlCallResult {
    const target = this.resolveTarget(params);
    if ('error' in target) {
      return target.error;
    }
    // select/focus are the explicit focus-intent verbs in cmux's socket policy,
    // so this is the one place we are allowed to move focus.
    this.host.show(target.record.key, false);
    return ok({ ...this.locationPayload(target.record), focused: true });
  }

  private async rename(params: JsonObject): Promise<ControlCallResult> {
    const target = this.resolveTarget(params);
    if ('error' in target) {
      return target.error;
    }
    const title = firstTrimmedString(params, ['title', 'name']);
    if (title === undefined) {
      return err('invalid_params', 'Missing or invalid title');
    }
    try {
      await this.host.rename(target.record.key, title);
    } catch (error) {
      return err('internal_error', `Failed to rename terminal: ${describe(error)}`);
    }
    return ok({ ...this.locationPayload(target.record), title });
  }

  private paneList(params: JsonObject): ControlCallResult {
    const scoped = this.scopedRecords(params, ['workspace_id']);
    if ('error' in scoped) {
      return scoped.error;
    }
    const windowId = this.host.windowId();
    const anchor = scoped.records[0];
    return ok({
      workspace_id: orNull(anchor?.workspaceId),
      workspace_ref: this.ref('workspace', anchor?.workspaceId),
      panes: scoped.records.map((record, index) => this.paneRow(record, index)),
      window_id: windowId,
      window_ref: this.ref('window', windowId),
      container_frame: { width: 0, height: 0 },
    });
  }

  private paneSurfaces(params: JsonObject): ControlCallResult {
    const target = this.resolveTarget(params);
    if ('error' in target) {
      return target.error;
    }
    const record = target.record;
    const windowId = this.host.windowId();
    return ok({
      workspace_id: record.workspaceId,
      workspace_ref: this.ref('workspace', record.workspaceId),
      pane_id: record.paneId,
      pane_ref: this.ref('pane', record.paneId),
      surfaces: [
        {
          id: record.surfaceId,
          ref: this.ref('surface', record.surfaceId),
          index: 0,
          title: record.name,
          type: 'terminal',
          selected: true,
        },
      ],
      window_id: windowId,
      window_ref: this.ref('window', windowId),
    });
  }

  private surfaceList(params: JsonObject): ControlCallResult {
    const scoped = this.scopedRecords(params, ['workspace_id', 'pane_id']);
    if ('error' in scoped) {
      return scoped.error;
    }
    const windowId = this.host.windowId();
    const anchor = scoped.records[0];
    return ok({
      workspace_id: orNull(anchor?.workspaceId),
      workspace_ref: this.ref('workspace', anchor?.workspaceId),
      surfaces: scoped.records.map((record, index) => this.surfaceRow(record, index)),
      window_id: windowId,
      window_ref: this.ref('window', windowId),
    });
  }

  /**
   * Listing verbs narrow to one terminal when scoped by a handle, and cover the
   * whole window otherwise.
   */
  private scopedRecords(
    params: JsonObject,
    keys: string[]
  ): { records: TerminalRecord[] } | { error: ControlCallResult } {
    const handle = firstTrimmedString(params, keys);
    if (handle === undefined) {
      return { records: this.host.list() };
    }
    const record = this.recordForHandle(handle);
    if (record === undefined) {
      return { error: err('not_found', 'Workspace not found', { handle }) };
    }
    return { records: [record] };
  }

  private sendText(params: JsonObject): ControlCallResult {
    if (!this.options.allowSend()) {
      return err('permission_denied', 'Sending input is disabled by termCli.allowSend');
    }
    // Empty strings are legitimate no-ops, but a missing key is a caller bug.
    const text = rawString(params, 'text');
    if (text === undefined) {
      return err('invalid_params', 'Missing or invalid text');
    }
    const target = this.resolveTarget(params);
    if ('error' in target) {
      return target.error;
    }
    if (target.record.exitCode !== undefined) {
      return err('invalid_params', 'Terminal has exited', {
        surface_id: target.record.surfaceId,
      });
    }
    this.host.sendText(target.record.key, text);
    return ok({ ...this.locationPayload(target.record), queued: false, sent: true });
  }

  private sendKey(params: JsonObject): ControlCallResult {
    if (!this.options.allowSend()) {
      return err('permission_denied', 'Sending input is disabled by termCli.allowSend');
    }
    const key = trimmedString(params, 'key');
    if (key === undefined) {
      return err('invalid_params', 'Missing or invalid key');
    }
    const sequence = keySequence(key);
    if (sequence === undefined) {
      return err('invalid_params', `Unknown key: ${key}`, { key });
    }
    const target = this.resolveTarget(params);
    if ('error' in target) {
      return target.error;
    }
    if (target.record.exitCode !== undefined) {
      return err('invalid_params', 'Terminal has exited', {
        surface_id: target.record.surfaceId,
      });
    }
    this.host.sendText(target.record.key, sequence);
    return ok({ ...this.locationPayload(target.record), key, queued: false, sent: true });
  }

  private readText(params: JsonObject): ControlCallResult {
    const target = this.resolveTarget(params);
    if ('error' in target) {
      return target.error;
    }
    const result = this.host.readText(target.record.key, {
      lines: positiveInteger(params, 'lines'),
      raw: readBoolean(params, 'raw') ?? false,
    });
    if (!result.available) {
      return err('unavailable', result.reason, { surface_id: target.record.surfaceId });
    }
    return ok({
      ...this.locationPayload(target.record),
      text: result.text,
      truncated: result.truncated,
      source: 'shell-integration',
    });
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
