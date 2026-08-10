/**
 * The Unix socket listener.
 *
 * Framing matches what the cmux CLI expects (see cmux `CLI/cmux.swift`
 * `SocketClient.send`): the client writes one newline-terminated command and
 * reads until it has one complete line back. So every reply is exactly one line
 * plus `\n`, and we never write anything the client did not ask for.
 *
 * The CLI also stats the socket before connecting and refuses a path that is
 * not a socket owned by the current uid, so binding under the user's own state
 * directory is all the authentication needed for a same-user client. cmux
 * additionally verifies process ancestry; we deliberately do not, because a
 * VS Code window has no cmux process tree to be a descendant of.
 */

import { existsSync, statSync, unlinkSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import * as net from 'node:net';
import { dirname } from 'node:path';

import {
  encodeResult,
  looksLikeV2,
  parseRequestLine,
  stripCapabilityEnvelope,
  type ControlRequest,
  type ControlCallResult,
} from './protocol';

/** Guard against a client that never sends a newline. */
const MAX_LINE_BYTES = 4 * 1024 * 1024;

export interface ServerHooks {
  readonly handle: (request: ControlRequest) => Promise<ControlCallResult>;
  readonly log: (message: string) => void;
}

export class ControlSocketServer {
  private server: net.Server | undefined;
  private boundPath: string | undefined;
  private readonly sockets = new Set<net.Socket>();

  constructor(private readonly hooks: ServerHooks) {}

  get path(): string | undefined {
    return this.boundPath;
  }

  get listening(): boolean {
    return this.server !== undefined;
  }

  /**
   * Binds `preferredPath`, or a `-<pid>`-suffixed sibling when that path is
   * held by another live listener (a second VS Code window, or cmux itself).
   * Returns the path actually bound.
   */
  async start(preferredPath: string): Promise<string> {
    if (this.server !== undefined) {
      throw new Error('Control socket server is already listening');
    }

    await mkdir(dirname(preferredPath), { recursive: true, mode: 0o700 });

    const candidates = [preferredPath, suffixedPath(preferredPath, String(process.pid))];
    let lastError: unknown = new Error(`Could not bind a control socket near ${preferredPath}`);
    for (const candidate of candidates) {
      if (!(await reclaimStaleSocket(candidate, this.hooks.log))) {
        continue;
      }
      try {
        this.server = await this.listen(candidate);
        this.boundPath = candidate;
        if (candidate !== preferredPath) {
          this.hooks.log(
            `${preferredPath} is in use by another listener; bound ${candidate} instead`
          );
        }
        return candidate;
      } catch (error) {
        lastError = error;
        if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') {
          break;
        }
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private listen(path: string): Promise<net.Server> {
    return new Promise((resolve, reject) => {
      const server = net.createServer({ allowHalfOpen: false });
      server.on('error', reject);
      server.listen(path, () => {
        server.removeListener('error', reject);
        server.on('error', (error) => this.hooks.log(`socket error: ${describe(error)}`));
        server.on('connection', (socket) => this.onConnection(socket));
        resolve(server);
      });
    });
  }

  private onConnection(socket: net.Socket): void {
    this.sockets.add(socket);
    socket.setNoDelay(true);

    let buffer = '';
    // Requests on one connection are answered in order, so a client that
    // pipelines still sees replies line up with its writes.
    let queue: Promise<void> = Promise.resolve();

    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      if (buffer.length > MAX_LINE_BYTES) {
        this.hooks.log('closing connection: request line exceeded size limit');
        socket.destroy();
        return;
      }
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        queue = queue.then(() => this.respond(socket, line));
        newline = buffer.indexOf('\n');
      }
    });

    socket.on('error', (error) => {
      // EPIPE/ECONNRESET are routine: the CLI closes as soon as it has its line.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EPIPE' && code !== 'ECONNRESET') {
        this.hooks.log(`connection error: ${describe(error)}`);
      }
    });
    socket.on('close', () => this.sockets.delete(socket));
  }

  private async respond(socket: net.Socket, rawLine: string): Promise<void> {
    const line = stripCapabilityEnvelope(rawLine.replace(/\r$/, ''));
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      return;
    }

    let reply: string;
    if (looksLikeV2(trimmed)) {
      const parsed = parseRequestLine(trimmed);
      if (parsed.kind === 'error') {
        reply = parsed.response;
      } else {
        try {
          reply = encodeResult(parsed.request.id, await this.hooks.handle(parsed.request));
        } catch (error) {
          this.hooks.log(`handler threw for ${parsed.request.method}: ${describe(error)}`);
          reply = encodeResult(parsed.request.id, {
            ok: false,
            code: 'internal_error',
            message: describe(error),
          });
        }
      }
    } else {
      reply = handleV1(trimmed);
    }

    if (!socket.destroyed && socket.writable) {
      socket.write(`${reply}\n`);
    }
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    const path = this.boundPath;
    this.boundPath = undefined;

    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();

    if (server !== undefined) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    // Node unlinks the path on close, but not if it crashed mid-flight.
    if (path !== undefined && existsSync(path)) {
      try {
        unlinkSync(path);
      } catch {
        /* the next start() reclaims it */
      }
    }
  }
}

/**
 * The v1 text protocol. cmux's own launch probe uses bare `ping`, and the CLI
 * surfaces an `ERROR:`-prefixed line verbatim, which is the clearest way to say
 * "this server speaks v2 only".
 */
export function handleV1(command: string): string {
  const verb = command.split(/\s+/)[0].toLowerCase();
  if (verb === 'ping') {
    return 'PONG';
  }
  return `ERROR: vscode-term-cli speaks the v2 JSON protocol; unsupported v1 command '${verb}'`;
}

function suffixedPath(path: string, suffix: string): string {
  const dot = path.lastIndexOf('.');
  const slash = path.lastIndexOf('/');
  return dot > slash ? `${path.slice(0, dot)}-${suffix}${path.slice(dot)}` : `${path}-${suffix}`;
}

/**
 * Makes `path` bindable, if it can be. bind(2) fails with EADDRINUSE for any
 * existing socket file, live or not, so a leftover file from a crashed window
 * has to be probed and unlinked before we can take the path over.
 *
 * Returns false when the path belongs to someone else — a live listener, or a
 * non-socket file we must not delete.
 */
async function reclaimStaleSocket(
  path: string,
  log: (message: string) => void
): Promise<boolean> {
  let stats;
  try {
    stats = statSync(path);
  } catch {
    return true;
  }
  if (!stats.isSocket()) {
    log(`${path} exists and is not a socket; refusing to replace it`);
    return false;
  }
  if (await hasLiveListener(path)) {
    return false;
  }
  try {
    unlinkSync(path);
    log(`removed stale socket file at ${path}`);
    return true;
  } catch (error) {
    log(`could not remove stale socket at ${path}: ${describe(error)}`);
    return false;
  }
}

/** Same check the cmux CLI makes before connecting: can anyone accept here? */
function hasLiveListener(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.connect(path);
    let settled = false;
    const finish = (live: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      probe.destroy();
      resolve(live);
    };
    probe.once('connect', () => finish(true));
    probe.once('error', () => finish(false));
    // A Unix-domain connect resolves immediately; anything slower is treated as
    // live so we never steal a path that might still be serving.
    probe.setTimeout(300, () => finish(true));
  });
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
