/**
 * A test client that frames requests exactly like the cmux CLI's
 * `SocketClient.send`: write one newline-terminated line, then read until the
 * buffer holds one complete single-line response.
 *
 * `isCompleteSingleLineResponse` is a direct port of the CLI's check, so a
 * reply this client accepts is a reply the real CLI accepts.
 */

import * as net from 'node:net';

export interface RawResponse {
  readonly line: string;
}

export class TestClient {
  private constructor(private readonly socket: net.Socket) {}

  static connect(path: string): Promise<TestClient> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(path);
      socket.once('connect', () => resolve(new TestClient(socket)));
      socket.once('error', reject);
    });
  }

  /** Sends a raw line and returns the response line (newline stripped). */
  send(line: string, timeoutMs = 5000): Promise<string> {
    return new Promise((resolve, reject) => {
      let buffer = '';
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`timed out waiting for a reply to: ${line}`));
      }, timeoutMs);

      const onData = (chunk: Buffer): void => {
        buffer += chunk.toString('utf8');
        if (isCompleteSingleLineResponse(buffer)) {
          cleanup();
          resolve(buffer.replace(/\n$/, ''));
        }
      };
      const onError = (error: Error): void => {
        cleanup();
        reject(error);
      };
      const onClose = (): void => {
        cleanup();
        if (buffer.length > 0) {
          resolve(buffer.replace(/\n$/, ''));
        } else {
          reject(new Error('socket closed before reply'));
        }
      };
      const cleanup = (): void => {
        clearTimeout(timer);
        this.socket.off('data', onData);
        this.socket.off('error', onError);
        this.socket.off('close', onClose);
      };

      this.socket.on('data', onData);
      this.socket.on('error', onError);
      this.socket.on('close', onClose);
      this.socket.write(`${line}\n`);
    });
  }

  /** Sends a v2 request and returns the decoded response object. */
  async call(
    method: string,
    params: Record<string, unknown> = {},
    id: unknown = 'test-1'
  ): Promise<Record<string, unknown>> {
    const line = await this.send(JSON.stringify({ id, method, params }));
    return JSON.parse(line) as Record<string, unknown>;
  }

  /** Sends a v2 request, asserting success, and returns `result`. */
  async result(
    method: string,
    params: Record<string, unknown> = {}
  ): Promise<Record<string, unknown>> {
    const response = await this.call(method, params);
    if (response.ok !== true) {
      throw new Error(`${method} failed: ${JSON.stringify(response.error)}`);
    }
    return response.result as Record<string, unknown>;
  }

  /** Writes several lines at once, then collects that many reply lines. */
  pipeline(lines: string[], timeoutMs = 5000): Promise<string[]> {
    return new Promise((resolve, reject) => {
      let buffer = '';
      const replies: string[] = [];
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`timed out; got ${replies.length}/${lines.length} replies`));
      }, timeoutMs);
      const cleanup = (): void => {
        clearTimeout(timer);
        this.socket.off('data', onData);
      };
      const onData = (chunk: Buffer): void => {
        buffer += chunk.toString('utf8');
        let newline = buffer.indexOf('\n');
        while (newline >= 0) {
          replies.push(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf('\n');
        }
        if (replies.length >= lines.length) {
          cleanup();
          resolve(replies);
        }
      };
      this.socket.on('data', onData);
      this.socket.write(lines.map((line) => `${line}\n`).join(''));
    });
  }

  close(): void {
    this.socket.destroy();
  }
}

/** Port of cmux `CLI/cmux.swift#isCompleteSingleLineResponse`. */
export function isCompleteSingleLineResponse(response: string): boolean {
  if (!response.includes('\n')) {
    return false;
  }
  const normalized = response.trim();
  if (normalized.length === 0 || normalized.includes('\n')) {
    return false;
  }
  if (
    normalized === 'OK' ||
    normalized === 'PONG' ||
    normalized.startsWith('OK ') ||
    normalized.startsWith('ERROR:')
  ) {
    return true;
  }
  try {
    JSON.parse(normalized);
    return true;
  } catch {
    return false;
  }
}
