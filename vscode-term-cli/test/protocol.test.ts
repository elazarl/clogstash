import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { Dispatcher, SUPPORTED_METHODS, keySequence } from '../src/dispatch';
import { HandleRegistry } from '../src/handles';
import { ControlSocketServer, handleV1 } from '../src/server';
import { defaultSocketPath, expandPath, resolveSocketPath } from '../src/socketPath';
import { stripAnsi, tailLines } from '../src/text';
import { stripCapabilityEnvelope } from '../src/protocol';
import { TestClient } from './client';
import { FakeHost } from './fakeHost';

interface Harness {
  readonly host: FakeHost;
  readonly server: ControlSocketServer;
  readonly path: string;
  readonly dir: string;
}

async function startHarness(names: string[] = ['bash', 'zsh']): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'vscode-term-cli-'));
  const host = new FakeHost(names);
  let boundPath = '';
  const dispatcher = new Dispatcher(host, new HandleRegistry(), {
    socketPath: () => boundPath,
    allowCreate: () => true,
    allowSend: () => true,
    version: '0.0.0-test',
  });
  const server = new ControlSocketServer({
    handle: (request) => dispatcher.handle(request),
    log: () => {},
  });
  boundPath = await server.start(join(dir, 'sock'));
  return { host, server, path: boundPath, dir };
}

async function stopHarness(harness: Harness): Promise<void> {
  await harness.server.stop();
  await rm(harness.dir, { recursive: true, force: true });
}

describe('wire protocol', () => {
  let harness: Harness;
  let client: TestClient;

  before(async () => {
    harness = await startHarness();
    client = await TestClient.connect(harness.path);
  });

  after(async () => {
    client.close();
    await stopHarness(harness);
  });

  it('answers system.ping and echoes the request id', async () => {
    const response = await client.call('system.ping', {}, 42);
    assert.deepEqual(response, { id: 42, ok: true, result: { pong: true } });
  });

  it('answers the v1 ping probe with PONG', async () => {
    assert.equal(await client.send('ping'), 'PONG');
  });

  it('rejects other v1 commands with an ERROR: line the CLI surfaces', async () => {
    const reply = await client.send('list_workspaces');
    assert.match(reply, /^ERROR: /);
  });

  it('accepts a capability-wrapped command', async () => {
    const request = JSON.stringify({ id: 'cap', method: 'system.ping', params: {} });
    const reply = await client.send(`_cmux_capability_v1 sometoken ${request}`);
    assert.deepEqual(JSON.parse(reply), { id: 'cap', ok: true, result: { pong: true } });
  });

  it('reports parse failures the way cmux does', async () => {
    assert.deepEqual(JSON.parse(await client.send('{not json')), {
      ok: false,
      error: { code: 'parse_error', message: 'Invalid JSON' },
    });
    assert.deepEqual(JSON.parse(await client.send('{"id":1}')), {
      id: 1,
      ok: false,
      error: { code: 'invalid_request', message: 'Missing method' },
    });
  });

  it('rejects an unknown method with method_not_found', async () => {
    const response = await client.call('workspace.teleport');
    assert.equal(response.ok, false);
    assert.deepEqual(response.error, { code: 'method_not_found', message: 'Unknown method' });
  });

  it('advertises its methods through system.capabilities', async () => {
    const result = await client.result('system.capabilities');
    assert.equal(result.protocol, 'cmux-socket');
    assert.equal(result.version, 2);
    assert.equal(result.socket_path, harness.path);
    assert.deepEqual(result.methods, [...SUPPORTED_METHODS]);
  });

  it('answers several pipelined requests in order', async () => {
    const replies = await client.pipeline([
      JSON.stringify({ id: 1, method: 'system.ping' }),
      JSON.stringify({ id: 2, method: 'window.current' }),
      JSON.stringify({ id: 3, method: 'system.ping' }),
    ]);
    assert.deepEqual(
      replies.map((line) => (JSON.parse(line) as { id: number }).id),
      [1, 2, 3]
    );
  });
});

describe('listing', () => {
  let harness: Harness;
  let client: TestClient;

  before(async () => {
    harness = await startHarness(['bash', 'zsh', 'fish']);
    client = await TestClient.connect(harness.path);
  });

  after(async () => {
    client.close();
    await stopHarness(harness);
  });

  it('lists terminals as workspaces with refs, indexes and selection', async () => {
    const result = await client.result('workspace.list');
    const workspaces = result.workspaces as Array<Record<string, unknown>>;
    assert.equal(workspaces.length, 3);
    assert.deepEqual(
      workspaces.map((w) => w.ref),
      ['workspace:1', 'workspace:2', 'workspace:3']
    );
    assert.deepEqual(
      workspaces.map((w) => w.index),
      [0, 1, 2]
    );
    assert.deepEqual(
      workspaces.map((w) => w.title),
      ['bash', 'zsh', 'fish']
    );
    assert.deepEqual(
      workspaces.map((w) => w.selected),
      [true, false, false]
    );
    // The CLI needs a UUID-shaped id to accept a handle without a lookup.
    for (const workspace of workspaces) {
      assert.match(workspace.id as string, /^[0-9a-f-]{36}$/);
    }
  });

  it('keeps refs stable across calls and never reuses an ordinal', async () => {
    const before = (await client.result('workspace.list')).workspaces as Array<
      Record<string, unknown>
    >;
    harness.host.close(harness.host.terminals[1].key);
    const after = (await client.result('workspace.list')).workspaces as Array<
      Record<string, unknown>
    >;
    assert.deepEqual(
      after.map((w) => w.ref),
      ['workspace:1', 'workspace:3']
    );
    harness.host.push('new-shell');
    const grown = (await client.result('workspace.list')).workspaces as Array<
      Record<string, unknown>
    >;
    assert.equal(grown[2].ref, 'workspace:4');
    assert.equal(before[0].id, grown[0].id);
  });

  it('aligns ordinals so workspace:N, pane:N and surface:N are one terminal', async () => {
    const workspaces = (await client.result('workspace.list')).workspaces as Array<
      Record<string, unknown>
    >;
    const surfaces = (await client.result('surface.list')).surfaces as Array<
      Record<string, unknown>
    >;
    const panes = (await client.result('pane.list')).panes as Array<Record<string, unknown>>;
    for (let index = 0; index < workspaces.length; index += 1) {
      const ordinal = (workspaces[index].ref as string).split(':')[1];
      assert.equal(surfaces[index].ref, `surface:${ordinal}`);
      assert.equal(panes[index].ref, `pane:${ordinal}`);
    }
  });

  it('lists one pane per workspace and one surface per pane', async () => {
    const panes = (await client.result('pane.list')).panes as Array<Record<string, unknown>>;
    assert.equal(panes.length, harness.host.list().length);
    for (const pane of panes) {
      assert.equal(pane.surface_count, 1);
      assert.equal((pane.surface_refs as string[]).length, 1);
    }

    const surfaces = (await client.result('surface.list')).surfaces as Array<
      Record<string, unknown>
    >;
    assert.deepEqual(
      surfaces.map((s) => s.type),
      surfaces.map(() => 'terminal')
    );

    // Scoped to one workspace, pane.list narrows to that terminal.
    const scoped = (await client.result('pane.list', { workspace_id: 'workspace:1' }))
      .panes as Array<Record<string, unknown>>;
    assert.equal(scoped.length, 1);
  });

  it('exposes the whole window through system.tree', async () => {
    const tree = await client.result('system.tree');
    const windows = tree.windows as Array<Record<string, unknown>>;
    assert.equal(windows.length, 1);
    const workspaces = windows[0].workspaces as Array<Record<string, unknown>>;
    assert.equal(workspaces.length, harness.host.list().length);
    const panes = workspaces[0].panes as Array<Record<string, unknown>>;
    assert.equal((panes[0].surfaces as unknown[]).length, 1);
  });

  it('routes a foreign window_id to not_found', async () => {
    const response = await client.call('workspace.list', {
      window_id: '00000000-0000-4000-8000-000000000000',
    });
    assert.equal(response.ok, false);
    assert.equal((response.error as { code: string }).code, 'not_found');
  });
});

describe('sending', () => {
  let harness: Harness;
  let client: TestClient;

  before(async () => {
    harness = await startHarness(['bash', 'zsh']);
    client = await TestClient.connect(harness.path);
  });

  after(async () => {
    client.close();
    await stopHarness(harness);
  });

  it('sends text to the active terminal when no handle is given', async () => {
    await client.result('surface.send_text', { text: 'echo hi\n' });
    assert.deepEqual(harness.host.sent.at(-1), {
      key: harness.host.terminals[0].key,
      text: 'echo hi\n',
    });
  });

  it('addresses a terminal by workspace ref, surface ref and raw uuid', async () => {
    const workspaces = (await client.result('workspace.list')).workspaces as Array<
      Record<string, unknown>
    >;
    const surfaces = (await client.result('surface.list')).surfaces as Array<
      Record<string, unknown>
    >;
    const second = harness.host.terminals[1].key;

    await client.result('surface.send_text', { workspace_id: 'workspace:2', text: 'by-ref' });
    assert.deepEqual(harness.host.sent.at(-1), { key: second, text: 'by-ref' });

    await client.result('surface.send_text', { surface_id: surfaces[1].ref, text: 'by-surface' });
    assert.deepEqual(harness.host.sent.at(-1), { key: second, text: 'by-surface' });

    await client.result('surface.send_text', { workspace_id: workspaces[1].id, text: 'by-uuid' });
    assert.deepEqual(harness.host.sent.at(-1), { key: second, text: 'by-uuid' });

    // tab_id is a documented alias for a surface handle.
    await client.result('surface.send_text', { tab_id: surfaces[1].id, text: 'by-tab' });
    assert.deepEqual(harness.host.sent.at(-1), { key: second, text: 'by-tab' });
  });

  it('echoes the full handle set so the CLI can print OK <ref>', async () => {
    const result = await client.result('surface.send_text', { text: 'x' });
    for (const key of [
      'window_id',
      'window_ref',
      'workspace_id',
      'workspace_ref',
      'pane_id',
      'pane_ref',
      'surface_id',
      'surface_ref',
    ]) {
      assert.ok(result[key] !== undefined && result[key] !== null, `missing ${key}`);
    }
    assert.equal(result.queued, false);
  });

  it('rejects a missing text param but allows an empty string', async () => {
    const missing = await client.call('surface.send_text', {});
    assert.equal(missing.ok, false);
    assert.equal((missing.error as { code: string }).code, 'invalid_params');
    await client.result('surface.send_text', { text: '' });
  });

  it('translates named keys to terminal bytes', async () => {
    await client.result('surface.send_key', { key: 'enter' });
    assert.equal(harness.host.sent.at(-1)?.text, '\r');
    await client.result('surface.send_key', { key: 'ctrl+c' });
    assert.equal(harness.host.sent.at(-1)?.text, '\x03');
    await client.result('surface.send_key', { key: 'up' });
    assert.equal(harness.host.sent.at(-1)?.text, '\x1b[A');

    const unknown = await client.call('surface.send_key', { key: 'hyper+banana' });
    assert.equal(unknown.ok, false);
    assert.equal((unknown.error as { code: string }).code, 'invalid_params');
  });

  it('reports a missing handle as not_found instead of guessing', async () => {
    const response = await client.call('surface.send_text', {
      workspace_id: 'workspace:999',
      text: 'nope',
    });
    assert.equal(response.ok, false);
    assert.equal((response.error as { code: string }).code, 'not_found');
  });
});

describe('creating', () => {
  let harness: Harness;
  let client: TestClient;

  before(async () => {
    harness = await startHarness(['bash']);
    client = await TestClient.connect(harness.path);
  });

  after(async () => {
    client.close();
    await stopHarness(harness);
  });

  it('creates a terminal with cwd, title and command', async () => {
    const result = await client.result('workspace.create', {
      cwd: '/tmp',
      title: 'builder',
      command: 'make -j4',
    });
    assert.equal(result.created, true);
    assert.match(result.workspace_ref as string, /^workspace:\d+$/);

    const created = harness.host.terminals.at(-1);
    assert.equal(created?.name, 'builder');
    assert.equal(created?.requestedCwd, '/tmp');
    assert.equal(created?.initialCommand, 'make -j4');
    assert.deepEqual(harness.host.sent.at(-1), { key: created?.key, text: 'make -j4\n' });
  });

  it('does not steal focus unless focus is requested', async () => {
    const before = harness.host.activeKey;
    await client.result('workspace.create', {});
    assert.equal(harness.host.activeKey, before);

    await client.result('workspace.create', { focus: true });
    assert.equal(harness.host.activeKey, harness.host.terminals.at(-1)?.key);
  });

  it('splits from the targeted terminal for surface.split', async () => {
    // `cmux new-split --workspace <ws>` names the parent with workspace_id only.
    const target = harness.host.terminals[0];
    const workspaces = (await client.result('workspace.list')).workspaces as Array<
      Record<string, unknown>
    >;
    const ref = workspaces.find((w) => w.id === target.workspaceId)?.ref as string;
    await client.result('surface.split', { workspace_id: ref, direction: 'right' });
    assert.equal(harness.host.terminals.at(-1)?.splitFrom, target.key);

    // workspace.create is never a split.
    await client.result('workspace.create', {});
    assert.equal(harness.host.terminals.at(-1)?.splitFrom, undefined);
  });

  it('rejects surface types and layouts it cannot honor', async () => {
    const browser = await client.call('surface.create', { type: 'browser' });
    assert.equal(browser.ok, false);
    assert.equal((browser.error as { code: string }).code, 'invalid_params');

    const layout = await client.call('workspace.create', { layout: { tabs: [] } });
    assert.equal(layout.ok, false);
  });

  it('closes, focuses and renames a terminal', async () => {
    const workspaces = (await client.result('workspace.list')).workspaces as Array<
      Record<string, unknown>
    >;
    const target = workspaces.at(-1) as Record<string, unknown>;

    await client.result('workspace.rename', { workspace_id: target.ref, title: 'renamed' });
    assert.equal(harness.host.renamed.at(-1)?.name, 'renamed');

    await client.result('workspace.select', { workspace_id: target.ref });
    assert.equal(harness.host.shown.at(-1)?.preserveFocus, false);

    const closed = await client.result('workspace.close', { workspace_id: target.ref });
    assert.equal(closed.closed, true);
    const remaining = (await client.result('workspace.list')).workspaces as unknown[];
    assert.equal(remaining.length, workspaces.length - 1);
  });
});

describe('reading output', () => {
  it('returns captured text, honors lines, and explains when unavailable', async () => {
    const harness = await startHarness(['bash']);
    const client = await TestClient.connect(harness.path);
    try {
      harness.host.terminals[0].output = 'one\ntwo\nthree\n';

      const all = await client.result('surface.read_text');
      assert.equal(all.text, 'one\ntwo\nthree\n');
      assert.equal(all.source, 'shell-integration');

      const tail = await client.result('surface.read_text', { lines: 2 });
      assert.equal(tail.text, 'two\nthree\n');

      harness.host.captureAvailable = false;
      const response = await client.call('surface.read_text');
      assert.equal(response.ok, false);
      assert.equal((response.error as { code: string }).code, 'unavailable');
    } finally {
      client.close();
      await stopHarness(harness);
    }
  });
});

describe('permission gates', () => {
  it('refuses create and send when disabled', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vscode-term-cli-'));
    const host = new FakeHost(['bash']);
    const dispatcher = new Dispatcher(host, new HandleRegistry(), {
      socketPath: () => 'unused',
      allowCreate: () => false,
      allowSend: () => false,
      version: '0.0.0-test',
    });
    const server = new ControlSocketServer({
      handle: (request) => dispatcher.handle(request),
      log: () => {},
    });
    const path = await server.start(join(dir, 'sock'));
    const client = await TestClient.connect(path);
    try {
      for (const method of ['workspace.create', 'surface.send_text']) {
        const response = await client.call(method, { text: 'x' });
        assert.equal(response.ok, false, method);
        assert.equal((response.error as { code: string }).code, 'permission_denied');
      }
      // Read-only verbs stay available.
      await client.result('workspace.list');
    } finally {
      client.close();
      await server.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('socket binding', () => {
  it('falls back to a suffixed path when the preferred one is live', async () => {
    const first = await startHarness(['bash']);
    const second = new ControlSocketServer({
      handle: async () => ({ ok: true, result: {} }),
      log: () => {},
    });
    try {
      const bound = await second.start(first.path);
      assert.notEqual(bound, first.path);
      assert.ok(bound.includes(String(process.pid)));
      // The original listener still answers.
      const client = await TestClient.connect(first.path);
      assert.equal(await client.send('ping'), 'PONG');
      client.close();
    } finally {
      await second.stop();
      await stopHarness(first);
    }
  });

  it('reclaims a socket file whose listener is gone', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vscode-term-cli-'));
    const path = join(dir, 'sock');
    // SIGKILL a listener so the socket file survives with nobody accepting —
    // node unlinks on a clean close, so a crash is the only way to get here.
    await leaveStaleSocket(path);

    const replacement = new ControlSocketServer({
      handle: async () => ({ ok: true, result: {} }),
      log: () => {},
    });
    try {
      assert.equal(await replacement.start(path), path);
      const client = await TestClient.connect(path);
      assert.equal(await client.send('ping'), 'PONG');
      client.close();
    } finally {
      await replacement.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses to replace a non-socket file at the preferred path', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vscode-term-cli-'));
    const path = join(dir, 'sock');
    await writeFile(path, 'not a socket');
    const server = new ControlSocketServer({
      handle: async () => ({ ok: true, result: {} }),
      log: () => {},
    });
    try {
      const bound = await server.start(path);
      assert.notEqual(bound, path);
      assert.equal(await readFile(path, 'utf8'), 'not a socket');
    } finally {
      await server.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

/** Binds `path` in a child process, then SIGKILLs it so the file is orphaned. */
async function leaveStaleSocket(path: string): Promise<void> {
  const child = spawn(
    process.execPath,
    ['-e', `require('net').createServer().listen(process.argv[1], () => {});`, path],
    { stdio: 'ignore' }
  );
  const deadline = Date.now() + 5000;
  while (!existsSync(path)) {
    if (Date.now() > deadline) {
      child.kill('SIGKILL');
      throw new Error('child never bound the socket');
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  child.kill('SIGKILL');
  await new Promise((resolve) => child.once('exit', resolve));
  assert.ok(existsSync(path), 'socket file should survive SIGKILL');
}

describe('units', () => {
  it('maps key names to sequences', () => {
    assert.equal(keySequence('enter'), '\r');
    assert.equal(keySequence('ESC'), '\x1b');
    assert.equal(keySequence('ctrl+d'), '\x04');
    assert.equal(keySequence('ctrl-z'), '\x1a');
    assert.equal(keySequence('shift+tab'), '\x1b[Z');
    assert.equal(keySequence('alt+f'), '\x1bf');
    assert.equal(keySequence('page_up'), '\x1b[5~');
    assert.equal(keySequence('a'), 'a');
    assert.equal(keySequence('nope'), undefined);
    assert.equal(keySequence(''), undefined);
  });

  it('strips only a well-formed capability envelope', () => {
    assert.equal(stripCapabilityEnvelope('_cmux_capability_v1 tok ping'), 'ping');
    assert.equal(stripCapabilityEnvelope('_cmux_capability_v1 tok'), '_cmux_capability_v1 tok');
    assert.equal(stripCapabilityEnvelope('ping'), 'ping');
  });

  it('answers the v1 probe without a socket', () => {
    assert.equal(handleV1('ping'), 'PONG');
    assert.match(handleV1('nope'), /^ERROR: /);
  });

  it('tails lines without losing one to a trailing newline', () => {
    assert.equal(tailLines('a\nb\nc\n', 2), 'b\nc\n');
    assert.equal(tailLines('a\nb\nc', 2), 'b\nc');
    assert.equal(tailLines('a\nb\n', 5), 'a\nb\n');
    assert.equal(tailLines('only', 1), 'only');
    assert.equal(tailLines('a\nb\n', 0), '');
    assert.equal(tailLines('', 3), '');
  });

  it('strips shell-integration escape sequences', () => {
    assert.equal(stripAnsi('\x1b[32mgreen\x1b[0m'), 'green');
    assert.equal(stripAnsi('\x1b]633;A\x07prompt$ ls'), 'prompt$ ls');
    assert.equal(stripAnsi('a\r\nb\rc'), 'a\nb\nc');
    assert.equal(stripAnsi('plain'), 'plain');
  });

  it('resolves socket paths', () => {
    assert.equal(expandPath('~/x', '/home/u'), '/home/u/x');
    assert.equal(expandPath('/abs', '/home/u'), '/abs');
    assert.equal(
      defaultSocketPath({}, '/home/u'),
      '/home/u/.local/state/vscode-term-cli/vscode-term.sock'
    );
    assert.equal(
      defaultSocketPath({ XDG_STATE_HOME: '/state' }, '/home/u'),
      '/state/vscode-term-cli/vscode-term.sock'
    );
    assert.equal(resolveSocketPath('  ', {}, '/home/u'), defaultSocketPath({}, '/home/u'));
    assert.equal(resolveSocketPath('~/s.sock', {}, '/home/u'), '/home/u/s.sock');
  });
});
