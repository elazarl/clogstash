#!/usr/bin/env node
/**
 * A dependency-free client for the vscode-term-cli control socket, for when the
 * cmux CLI is not installed. Same wire protocol: one JSON line per request, one
 * reply line per request.
 *
 *   term-cli.mjs list
 *   term-cli.mjs new [--cwd DIR] [--name NAME] [--command CMD] [--focus]
 *   term-cli.mjs send <handle> <text>
 *   term-cli.mjs key <handle> <key>
 *   term-cli.mjs read [handle] [--lines N] [--raw]
 *   term-cli.mjs close <handle>
 *   term-cli.mjs focus <handle>
 *   term-cli.mjs tree
 *   term-cli.mjs rpc <method> [json-params]
 *
 * <handle> is a ref (workspace:2, surface:2), or a UUID from `list --json`.
 * Socket path: --socket PATH, else $CMUX_SOCKET_PATH, else the default.
 */

import net from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

const argv = process.argv.slice(2);

function takeOption(name) {
  const index = argv.indexOf(`--${name}`);
  if (index < 0) {
    return undefined;
  }
  const value = argv[index + 1];
  if (value === undefined) {
    fail(`--${name} requires a value`);
  }
  argv.splice(index, 2);
  return value;
}

function takeFlag(name) {
  const index = argv.indexOf(`--${name}`);
  if (index < 0) {
    return false;
  }
  argv.splice(index, 1);
  return true;
}

function fail(message) {
  process.stderr.write(`term-cli: ${message}\n`);
  process.exit(1);
}

function defaultSocketPath() {
  const stateHome = process.env.XDG_STATE_HOME?.trim();
  const base =
    stateHome !== undefined && stateHome.length > 0
      ? stateHome
      : join(homedir(), '.local', 'state');
  return join(base, 'vscode-term-cli', 'vscode-term.sock');
}

/** Unescapes the `\n`/`\t`/`\\` forms cmux's `send` accepts. */
function unescape(text) {
  return text.replace(/\\(n|r|t|\\)/g, (_, code) =>
    code === 'n' ? '\n' : code === 'r' ? '\r' : code === 't' ? '\t' : '\\'
  );
}

function call(socketPath, method, params) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    let buffer = '';
    socket.on('connect', () => {
      socket.write(`${JSON.stringify({ id: 1, method, params })}\n`);
    });
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const newline = buffer.indexOf('\n');
      if (newline < 0) {
        return;
      }
      const line = buffer.slice(0, newline);
      socket.destroy();
      try {
        resolve(JSON.parse(line));
      } catch {
        reject(new Error(`unparseable reply: ${line}`));
      }
    });
    socket.on('error', (error) =>
      reject(
        error.code === 'ENOENT'
          ? new Error(`no control socket at ${socketPath} — is the VS Code window open?`)
          : error
      )
    );
    socket.on('close', () => {
      if (buffer.length === 0) {
        reject(new Error('socket closed before reply'));
      }
    });
  });
}

const socketPath = takeOption('socket') ?? process.env.CMUX_SOCKET_PATH ?? defaultSocketPath();
const jsonOutput = takeFlag('json');
const command = argv.shift();

/** Adds the right handle param, letting the server pick when none is given. */
function target(handle) {
  return handle === undefined ? {} : { workspace_id: handle };
}

const commands = {
  async list() {
    const result = await send('workspace.list', {});
    if (jsonOutput) {
      return result;
    }
    if (result.workspaces.length === 0) {
      process.stdout.write('No terminals\n');
      return undefined;
    }
    for (const workspace of result.workspaces) {
      const marker = workspace.selected ? '*' : ' ';
      const cwd = workspace.current_directory ? `  (${workspace.current_directory})` : '';
      process.stdout.write(`${marker} ${workspace.ref}  ${workspace.title}${cwd}\n`);
    }
    return undefined;
  },

  async new() {
    const params = {};
    const cwd = takeOption('cwd');
    const name = takeOption('name');
    const commandText = takeOption('command');
    if (cwd !== undefined) params.cwd = cwd;
    if (name !== undefined) params.title = name;
    if (commandText !== undefined) params.command = commandText;
    if (takeFlag('focus')) params.focus = true;
    const result = await send('workspace.create', params);
    return jsonOutput ? result : void process.stdout.write(`OK ${result.workspace_ref}\n`);
  },

  async send() {
    const handle = argv.shift();
    const text = argv.join(' ');
    if (handle === undefined || text.length === 0) {
      fail('usage: term-cli.mjs send <handle> <text>');
    }
    const result = await send('surface.send_text', {
      ...target(handle),
      text: unescape(text),
    });
    return jsonOutput ? result : void process.stdout.write(`OK ${result.surface_ref}\n`);
  },

  async key() {
    const handle = argv.shift();
    const key = argv.shift();
    if (handle === undefined || key === undefined) {
      fail('usage: term-cli.mjs key <handle> <key>');
    }
    const result = await send('surface.send_key', { ...target(handle), key });
    return jsonOutput ? result : void process.stdout.write(`OK ${result.surface_ref}\n`);
  },

  async read() {
    const lines = takeOption('lines');
    const raw = takeFlag('raw');
    const params = { ...target(argv.shift()) };
    if (lines !== undefined) params.lines = Number(lines);
    if (raw) params.raw = true;
    const result = await send('surface.read_text', params);
    return jsonOutput ? result : void process.stdout.write(result.text);
  },

  async close() {
    const handle = argv.shift();
    if (handle === undefined) {
      fail('usage: term-cli.mjs close <handle>');
    }
    const result = await send('workspace.close', target(handle));
    return jsonOutput ? result : void process.stdout.write('OK\n');
  },

  async focus() {
    const handle = argv.shift();
    if (handle === undefined) {
      fail('usage: term-cli.mjs focus <handle>');
    }
    const result = await send('workspace.select', target(handle));
    return jsonOutput ? result : void process.stdout.write('OK\n');
  },

  async tree() {
    return send('system.tree', {});
  },

  async rpc() {
    const method = argv.shift();
    if (method === undefined) {
      fail('usage: term-cli.mjs rpc <method> [json-params]');
    }
    const raw = argv.join(' ').trim();
    let params = {};
    if (raw.length > 0) {
      try {
        params = JSON.parse(raw);
      } catch (error) {
        fail(`params must be valid JSON: ${error.message}`);
      }
    }
    return send(method, params);
  },
};

async function send(method, params) {
  const response = await call(socketPath, method, params);
  if (response.ok !== true) {
    const error = response.error ?? {};
    fail(`${error.code ?? 'error'}: ${error.message ?? 'request failed'}`);
  }
  return response.result;
}

if (command === undefined || command === '--help' || command === '-h') {
  process.stdout.write(
    [
      'usage: term-cli.mjs [--socket PATH] [--json] <command> [args]',
      '',
      'commands: list, new, send, key, read, close, focus, tree, rpc',
      `socket:   ${socketPath}`,
      '',
    ].join('\n')
  );
  process.exit(command === undefined ? 1 : 0);
}

const handler = commands[command];
if (handler === undefined) {
  fail(`unknown command '${command}'. Try --help.`);
}

try {
  const result = await handler();
  if (result !== undefined) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  }
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
