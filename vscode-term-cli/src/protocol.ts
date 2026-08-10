/**
 * Wire format for the cmux control socket, v1 (line-oriented text) and v2
 * (newline-delimited JSON-RPC-ish envelopes).
 *
 * Shapes here mirror cmux's `CmuxControlSocket` package so that the stock
 * `cmux` CLI can talk to this server unmodified:
 *
 *   request   {"id":<any>,"method":"<name>","params":{...}}\n
 *   success   {"id":<echoed>,"ok":true,"result":{...}}\n
 *   failure   {"id":<echoed>,"ok":false,"error":{"code":"...","message":"..."}}\n
 *
 * See cmux `Wire/ControlRequestParser.swift` and `Wire/ControlResponseEncoder.swift`.
 */

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export type JsonObject = { [key: string]: JsonValue };

/**
 * Prefix cmux-created terminals use to present an inherited capability token
 * (`CMUX_SOCKET_CAPABILITY`) alongside the command. cmux uses it to authorize
 * clients whose process tree was reparented; we accept and discard it, because
 * a Unix socket owned by the current user is already the trust boundary here.
 *
 * See cmux `Transport/SocketClientCapabilityCommand.swift`.
 */
export const CAPABILITY_WIRE_PREFIX = '_cmux_capability_v1';

export interface ControlRequest {
  /** Echoed verbatim in the response; `null` when the request omitted it. */
  readonly id: JsonValue;
  readonly method: string;
  readonly params: JsonObject;
}

export type ControlCallResult =
  | { readonly ok: true; readonly result: JsonObject }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly data?: JsonObject;
    };

export function ok(result: JsonObject): ControlCallResult {
  return { ok: true, result };
}

export function err(code: string, message: string, data?: JsonObject): ControlCallResult {
  return data === undefined ? { ok: false, code, message } : { ok: false, code, message, data };
}

/**
 * Strips the capability envelope from a raw wire line, if present.
 *
 * `_cmux_capability_v1 <token> <command>` -> `<command>`. A malformed envelope
 * (no token, or no command after it) is returned unchanged so it fails the
 * normal way rather than silently becoming a different command.
 */
export function stripCapabilityEnvelope(line: string): string {
  const prefix = `${CAPABILITY_WIRE_PREFIX} `;
  if (!line.startsWith(prefix)) {
    return line;
  }
  const remainder = line.slice(prefix.length);
  const separator = remainder.indexOf(' ');
  if (separator <= 0) {
    return line;
  }
  const command = remainder.slice(separator + 1);
  return command.length === 0 ? line : command;
}

/** One line of JSON, with any stray newline escaped (cmux does the same). */
export function encodeLine(value: JsonObject): string {
  return JSON.stringify(value).replace(/\n/g, '\\n');
}

export function encodeOk(id: JsonValue, result: JsonObject): string {
  return encodeLine({ id, ok: true, result });
}

export function encodeError(
  id: JsonValue,
  code: string,
  message: string,
  data?: JsonObject
): string {
  const error: JsonObject = { code, message };
  if (data !== undefined) {
    error.data = data;
  }
  return encodeLine({ id, ok: false, error });
}

export function encodeResult(id: JsonValue, result: ControlCallResult): string {
  return result.ok
    ? encodeOk(id, result.result)
    : encodeError(id, result.code, result.message, result.data);
}

export type ParseOutcome =
  | { readonly kind: 'request'; readonly request: ControlRequest }
  | { readonly kind: 'error'; readonly response: string };

/**
 * Parses one v2 request line, classifying defects the way cmux's strict
 * dispatcher does. The UTF-8/JSON/object failures predate id extraction, so
 * those responses carry no `id` key at all; only a missing `method` echoes it.
 */
export function parseRequestLine(line: string): ParseOutcome {
  let decoded: unknown;
  try {
    decoded = JSON.parse(line);
  } catch {
    return {
      kind: 'error',
      response: encodeLine({
        ok: false,
        error: { code: 'parse_error', message: 'Invalid JSON' },
      }),
    };
  }

  if (decoded === null || typeof decoded !== 'object' || Array.isArray(decoded)) {
    return {
      kind: 'error',
      response: encodeLine({
        ok: false,
        error: { code: 'invalid_request', message: 'Expected JSON object' },
      }),
    };
  }

  const object = decoded as Record<string, unknown>;
  const id: JsonValue = 'id' in object ? (object.id as JsonValue) ?? null : null;
  const rawMethod = typeof object.method === 'string' ? object.method.trim() : '';
  if (rawMethod.length === 0) {
    return {
      kind: 'error',
      response: encodeError(id, 'invalid_request', 'Missing method'),
    };
  }

  const rawParams = object.params;
  const params: JsonObject =
    rawParams !== null && typeof rawParams === 'object' && !Array.isArray(rawParams)
      ? (rawParams as JsonObject)
      : {};

  return { kind: 'request', request: { id, method: rawMethod, params } };
}

/** True when the line should be handled as a v2 JSON envelope. */
export function looksLikeV2(line: string): boolean {
  return line.trimStart().startsWith('{');
}

// --- param readers -------------------------------------------------------
// Acceptance rules follow cmux `Coordinator/ControlCommandCoordinator+Params.swift`.

export function rawString(params: JsonObject, key: string): string | undefined {
  const value = params[key];
  return typeof value === 'string' ? value : undefined;
}

export function trimmedString(params: JsonObject, key: string): string | undefined {
  const value = rawString(params, key)?.trim();
  return value !== undefined && value.length > 0 ? value : undefined;
}

export function firstTrimmedString(params: JsonObject, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = trimmedString(params, key);
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
}

export function boolean(params: JsonObject, key: string): boolean | undefined {
  const value = params[key];
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === 'yes' || normalized === '1') {
      return true;
    }
    if (normalized === 'false' || normalized === 'no' || normalized === '0') {
      return false;
    }
  }
  return undefined;
}

export function positiveInteger(params: JsonObject, key: string): number | undefined {
  const value = params[key];
  const numeric =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(numeric)) {
    return undefined;
  }
  const truncated = Math.trunc(numeric);
  return truncated > 0 ? truncated : undefined;
}

export function stringMap(params: JsonObject, key: string): Record<string, string> | undefined {
  const value = params[key];
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [entryKey, entryValue] of Object.entries(value)) {
    const normalizedKey = entryKey.trim();
    if (normalizedKey.length > 0 && typeof entryValue === 'string') {
      out[normalizedKey] = entryValue;
    }
  }
  return out;
}

export function orNull(value: string | number | boolean | undefined | null): JsonValue {
  return value === undefined || value === null ? null : value;
}
